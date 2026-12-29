// The cross-tenant admin-WRITE RLS layer, carved out of the open @caisson-sh/tenancy-rls into this
// package.
//
// An operator control plane must CHANGE state across tenants (comp a grant, correct a wallet) — the
// exact inverse of the adopter `app` role's fail-closed tenant isolation. Reads use a dedicated
// SELECT-only `admin` role elsewhere in the stack; this is its WRITE twin, DB-separated on purpose:
// admin writes NEVER run as the adopter `app` role, so a bug in the adopter runtime can never reach
// cross-tenant write privilege and vice-versa. RLS stays the single mechanism — a second, ROLE-SCOPED
// permissive policy (`TO admin_write`, checking `current_user`) lets only this role write any tenant's row;
// the tenant-isolation policy is unchanged (a `TO admin_write` policy never matches the `app` role).
// The one-account-per-call bound is the APP layer (each mutation takes exactly one target account id +
// the writer filters on it) plus the caller's own authentication gate + a dual audit log — not a GUC,
// because the cross-tenant policy checks the role, never the account.
//
// ROLE-GUARD DUPLICATION: `withAdminWrite` needs the same fail-closed "the role I SET LOCAL into is
// genuinely unprivileged (not SUPERUSER/BYPASSRLS)" pre-flight that `withTenant`/`withUser` use.
// That guard is FILE-PRIVATE inside @caisson-sh/tenancy-rls. Rather than widen the open tenancy-rls
// PUBLIC API with a new export just for this one consumer, the guard is DUPLICATED here (~35
// LOC, self-contained). Chosen over exporting a public helper because the instruction is to keep
// the open tenancy-rls surface as small as the choice allows — and the smallest possible surface is
// the UNCHANGED one. A security fix to the privileged-role check must be applied in BOTH homes (the
// one cost of the duplication, accepted here for the API-minimality benefit).
import { TenancyError, ValidationError } from "@caisson-sh/kernel";
import type { TenantExecutor, Transactor } from "@caisson-sh/tenancy-rls";

/**
 * Fail-closed role pre-flight — DUPLICATED from @caisson-sh/tenancy-rls (see the seam note above).
 * A SUPERUSER or BYPASSRLS role silently no-ops `FORCE ROW LEVEL SECURITY`, reopening the
 * cross-tenant leak with zero runtime signal — this throws before that role is ever assumed. A
 * missing role is refused too (fail-closed, not fail-open on a typo). Runs in every transaction and
 * remembers nothing: a role can be granted BYPASSRLS while the process runs.
 */
async function assertRoleNotPrivileged(
  tx: TenantExecutor,
  role: string,
): Promise<void> {
  const { rows } = await tx.query<{
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1`, [role]);
  const row = rows[0];
  if (!row || row.rolsuper || row.rolbypassrls) {
    throw new TenancyError(
      `Refusing to use role "${role}" for tenant isolation: it must exist and be neither SUPERUSER nor BYPASSRLS`,
    );
  }
}

/** The write-capable, cross-tenant Postgres role the operator mutation surface writes as. Never a superuser. */
export const ADMIN_WRITE_ROLE = "admin_write";

/** Idempotent `CREATE ROLE admin_write` — for the PGlite dev/test double; prod provisions it at DEPLOY. */
export const ADMIN_WRITE_ROLE_BOOTSTRAP_SQL = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${ADMIN_WRITE_ROLE}') THEN
    CREATE ROLE ${ADMIN_WRITE_ROLE} NOLOGIN;
  END IF;
END $$;
`;

// Names go into DDL as text, because Postgres takes no parameters there. The same rule as
// `buildTenantPolicySql` in @caisson-sh/tenancy-rls, kept here for the reason given at the top.
const TABLE_NAME = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const ROLE_NAME = /^(?:[\p{L}_][\p{L}\p{N}_$]*|"[^"\p{Cc}]+")$/u;

function assertSqlNames(table: string, role: string): void {
  if (!TABLE_NAME.test(table) || !ROLE_NAME.test(role)) {
    throw new ValidationError(
      `admin policy SQL needs a plain table name and a role name, got ${JSON.stringify({ table, role })}`,
    );
  }
}

export interface AdminWritePolicyOptions {
  /** The write role the cross-tenant policy is scoped to. Default `admin_write`. */
  role?: string;
}

const PG_UNQUOTED_ROLE = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const PG_QUOTED_ROLE = /^"[^"'\\;\p{Cc}]+"$/u;

interface NormalizedRole {
  /** Role identifier for SQL `TO`/`FROM` clauses (keeps double quotes when quoted). */
  sqlRole: string;
  /** Role name as Postgres `current_user` reports it (folded when unquoted, exact inner text when quoted). */
  currentUser: string;
}

function normalizeRoleName(role: string): NormalizedRole {
  // Postgres reads `public`, quoted or not, as "every role", so the GRANT would go to everyone.
  if (/^"?public"?$/i.test(role)) {
    throw new ValidationError(
      'Invalid Postgres role identifier "public" for admin policy: it means every role',
    );
  }
  if (PG_UNQUOTED_ROLE.test(role)) {
    // Postgres folds unquoted ASCII uppercase letters to lowercase; fold once here so `TO <role>`
    // and `current_user = '<role>'` always compare identical values (even when a caller passes "Staff").
    const folded = role.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
    return { sqlRole: folded, currentUser: folded };
  }
  if (PG_QUOTED_ROLE.test(role)) {
    // Quoted identifiers keep their double quotes after `TO`/`FROM` and keep exact case inside
    // `current_user = '<inner>'`. Quotes, semicolons, backslashes, and control characters (including
    // NUL) are refused so SQL can never break out of either the identifier or the string literal.
    return { sqlRole: role, currentUser: role.slice(1, -1) };
  }
  throw new ValidationError(
    `Invalid Postgres role identifier ${JSON.stringify(role)} for admin policy`,
  );
}

/**
 * SQL that lets the `admin_write` role INSERT/UPDATE/SELECT every row of `table` cross-tenant,
 * WITHOUT widening what any other role — including a login role that has been granted membership
 * in `admin_write` — sees when it has not explicitly executed `SET LOCAL ROLE admin_write`.
 * Emitted ALONGSIDE the table's existing `buildTenantPolicySql` output: a
 * `GRANT SELECT, INSERT, UPDATE ... TO admin_write` (no DELETE — the mutation surface soft-revokes,
 * never hard-deletes) plus a `TO admin_write USING (current_user = 'admin_write') WITH CHECK
 * (current_user = 'admin_write')` policy. Checking `current_user` ensures an inheriting login role
 * does not match this policy unless it explicitly assumes the role via `withAdminWrite`.
 */
export function buildAdminWritePolicySql(
  table: string,
  { role = ADMIN_WRITE_ROLE }: AdminWritePolicyOptions = {},
): string {
  assertSqlNames(table, role);
  const { sqlRole, currentUser } = normalizeRoleName(role);
  return [
    // Idempotent so re-running DEPLOY provisioning never errors: GRANT is a no-op when already held,
    // and DROP POLICY IF EXISTS clears any prior policy before CREATE (Postgres has no
    // CREATE POLICY IF NOT EXISTS). The policy body is fixed, so drop-then-create is safe to repeat.
    `GRANT SELECT, INSERT, UPDATE ON ${table} TO ${sqlRole};`,
    `DROP POLICY IF EXISTS ${table}_admin_write ON ${table};`,
    `DROP POLICY IF EXISTS ${table}_admin_select ON ${table};`,
    `CREATE POLICY ${table}_admin_write ON ${table}`,
    `  TO ${sqlRole}`,
    `  USING (current_user = '${currentUser}')`,
    `  WITH CHECK (current_user = '${currentUser}');`,
  ].join("\n");
}

/**
 * SQL that lets the `admin_write` role cross-tenant SELECT `table`, WITHOUT the INSERT/UPDATE grant
 * `buildAdminWritePolicySql` also carries. Use this for a table the operator mutation
 * surface only ever READS (e.g. an existence check on the base auth `account_member` table) — the
 * blast radius of a bug in that surface then stops at a cross-tenant read, never a cross-tenant
 * write, on a table it has no legitimate reason to mutate. Same idempotent
 * drop-then-create shape as the write variant — and it also DROPs the write-variant policy and
 * REVOKEs INSERT/UPDATE, so re-provisioning a database that previously ran
 * `buildAdminWritePolicySql` for the same table converges to SELECT-only instead of keeping the
 * stale write grant. Requires `current_user = role` so an inheriting login role cannot read
 * cross-tenant rows without explicitly assuming the role.
 */
export function buildAdminSelectPolicySql(
  table: string,
  { role = ADMIN_WRITE_ROLE }: AdminWritePolicyOptions = {},
): string {
  assertSqlNames(table, role);
  const { sqlRole, currentUser } = normalizeRoleName(role);
  return [
    `GRANT SELECT ON ${table} TO ${sqlRole};`,
    `REVOKE INSERT, UPDATE ON ${table} FROM ${sqlRole};`,
    `DROP POLICY IF EXISTS ${table}_admin_write ON ${table};`,
    `DROP POLICY IF EXISTS ${table}_admin_select ON ${table};`,
    `CREATE POLICY ${table}_admin_select ON ${table}`,
    `  FOR SELECT`,
    `  TO ${sqlRole}`,
    `  USING (current_user = '${currentUser}');`,
  ].join("\n");
}

/**
 * Run `fn` cross-tenant as the `admin_write` role: opens a transaction and `SET LOCAL ROLE
 * admin_write` for its life. No account GUC is bound — the `TO admin_write` policy, which checks
 * `current_user`, admits every tenant's rows, so the one-account bound is the caller's responsibility (pass
 * exactly one target account id; the writer filters on it). Mirrors `withAdminRead`, but for
 * WRITES, and — like `withTenant` — refuses a SUPERUSER/BYPASSRLS role via the role guard
 * (fail-closed). The one seam every operator mutation writes through; never the pool directly.
 */
export async function withAdminWrite<T>(
  db: Transactor,
  fn: (tx: TenantExecutor) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await assertRoleNotPrivileged(tx, ADMIN_WRITE_ROLE);
    await tx.exec(`SET LOCAL ROLE ${ADMIN_WRITE_ROLE}`);
    return fn(tx);
  });
}
