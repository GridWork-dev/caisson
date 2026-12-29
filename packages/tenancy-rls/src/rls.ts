// Fail-closed multi-tenant RLS. `withTenant` is the SOLE entry to tenant data: it opens a
// transaction, drops to the non-superuser `app` role, and binds `app.current_account` for the life
// of the transaction. RLS policies read that GUC, so a query that forgets its `WHERE account_id =
// …` still returns only the caller's rows — and a code path that forgets `withTenant` entirely has
// no GUC bound and sees nothing. That last part needs an ordinary login role: no policy binds a superuser
// or a BYPASSRLS role, such as the default roles of Supabase and Neon, and they see every row there.
import { TenancyError, ValidationError } from "@caisson-sh/kernel";

/** The Postgres GUC that carries the active account id into RLS policies. */
export const TENANT_GUC = "app.current_account";

/**
 * The Postgres GUC that carries the active USER id into RLS policies. Used only for the
 * identity→account resolution bootstrap: "which accounts does this user belong to?" is a
 * cross-account read keyed by user, which the tenant GUC cannot express. A table that participates
 * in that lookup (e.g. `account_member`) carries a policy clause `user_id =
 * current_setting(USER_GUC)` ORed with the tenant clause. `withUser` binds this GUC and empties the
 * tenant GUC (and vice versa), so the two access paths never widen each other.
 */
export const USER_GUC = "app.current_user";

/** Minimal query surface: PGlite and its transactions have it, `createPgTransactor` makes it for `pg`. */
export interface TenantExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
}

/**
 * A client that can open a transaction: PGlite, or a `pg` pool wrapped by `createPgTransactor`.
 *
 * An implementation of your own must not run two transactions on one connection at the same time. Postgres
 * has only one there, so when one of them is rolled back, the other loses its tenant and its role.
 */
export interface Transactor {
  transaction<T>(fn: (tx: TenantExecutor) => Promise<T>): Promise<T>;
}

/** The role that all tenant work runs as. */
const TENANT_ROLE = "app";

/** What `pg_roles` says about a role; without a row the role does not exist. */
interface RoleRights {
  readonly rolsuper?: boolean | null;
  readonly rolbypassrls?: boolean | null;
}

/**
 * A SUPERUSER or BYPASSRLS role silently turns `FORCE ROW LEVEL SECURITY` off, so every tenant would see
 * the rows of all others without any sign of it. Such a role is refused, and so is one that is missing.
 */
function assertRoleNotPrivileged(rights: RoleRights | undefined): void {
  if (rights?.rolsuper !== false || rights.rolbypassrls !== false) {
    throw new TenancyError(
      `Refusing to use role "${TENANT_ROLE}" for tenant isolation: it must exist and be neither SUPERUSER nor BYPASSRLS`,
    );
  }
}

/** Carries the mark of the scope that this transaction was opened for. */
const SCOPE_MARK_GUC = "app.caisson_scope";
/** A scope that is being opened or still running. */
interface OpenScope {
  readonly mark: string;
  /** The setting and its value: whose rows the scope may see. */
  readonly holder: string;
  /** Itself, and every scope for the same holder that runs on its binding. */
  users: number;
  /** Somebody else tried to open a scope on this connection. */
  clashed: boolean;
}
const openScopes = new Map<string, OpenScope>();
let scopeCount = 0;

function clash(): TenancyError {
  return new TenancyError(
    "Refusing two scopes for different accounts or users that are open on the same connection",
  );
}

/** `tx` for one scope. After a clash nothing more is sent, because the binding may be gone. */
function guardExecutor(tx: TenantExecutor, scope: OpenScope): TenantExecutor {
  const executor: TenantExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]) {
      if (scope.clashed) throw clash();
      return tx.query<T>(sql, params);
    },
    async exec(sql) {
      if (scope.clashed) throw clash();
      return tx.exec(sql);
    },
  };
  return executor;
}

// Binds nothing when the transaction carries another mark than $6. OFFSET 0 keeps Postgres from reading
// the mark again after it was set. The rights of the role come with it, so that they are checked in every
// transaction without a query of their own: they can change while the application runs.
const BIND_SCOPE_SQL = `
  SELECT found.mark, role.rolsuper, role.rolbypassrls,
    CASE WHEN found.mark IN ('', $6) THEN set_config($1, $2, true) END,
    CASE WHEN found.mark IN ('', $6) THEN set_config($4, $5, true) END,
    CASE WHEN found.mark IN ('', $6) AND current_setting($3, true) <> ''
      THEN set_config($3, '', true) END
  FROM pg_roles AS role
  RIGHT JOIN (SELECT COALESCE(current_setting($4, true), '') AS mark OFFSET 0) AS found
    ON role.rolname = '${TENANT_ROLE}'`;

/**
 * Run `fn` with one scope bound for the life of this transaction. A value that the connection still
 * carries for the OTHER scope (set earlier for the whole session) is emptied, or a dual-scope policy would
 * admit the rows of both. Where there is no such value nothing is set, so an unset GUC stays NULL.
 *
 * A `Transactor` whose `transaction()` can be a savepoint may run several scopes on one connection, which
 * has one binding for all of them. Refused is a scope for another account or user while one is being opened
 * or still running there, whether it is nested in that one or was started next to it. That one is refused
 * from then on as well, because rolling back the new savepoint can take its binding away: its next query
 * throws, and so does the end of its callback. Two scopes for the same account or user are not refused, and
 * a scope may follow one that has ended.
 */
async function runInScope<T>(
  db: Transactor,
  guc: string,
  value: string,
  otherGuc: string,
  fn: (tx: TenantExecutor) => Promise<T>,
): Promise<T> {
  const holder = `${guc}=${value}`;
  return db.transaction(async (tx) => {
    const own: OpenScope = {
      mark: String(++scopeCount),
      holder,
      users: 1,
      clashed: false,
    };
    // Bind the GUC first (as the privileged role), then drop to `app` for the actual work.
    const bind = async (replace: string): Promise<string> => {
      const params = [guc, value, otherGuc, SCOPE_MARK_GUC, own.mark, replace];
      const { rows } = await tx.query<{ mark?: string } & RoleRights>(
        BIND_SCOPE_SQL,
        params,
      );
      assertRoleNotPrivileged(rows[0]);
      return rows[0]?.mark ?? "";
    };
    // Known before its first query, so that a scope which is still being opened counts as well.
    openScopes.set(own.mark, own);
    let scope = own;
    try {
      let ended = "";
      for (;;) {
        const found = await bind(ended);
        if (found === "" || found === ended) break;
        const open = openScopes.get(found);
        if (open === undefined) {
          // Take the place of a scope that has ended, unless another one is quicker.
          ended = found;
          continue;
        }
        if (open.holder !== holder) {
          open.clashed = true;
          throw clash();
        }
        openScopes.delete(own.mark);
        open.users += 1;
        scope = open;
        break;
      }
      await tx.exec(`SET LOCAL ROLE ${TENANT_ROLE}`);
      const result = await fn(guardExecutor(tx, scope));
      if (scope.clashed) throw clash();
      return result;
    } finally {
      scope.users -= 1;
      if (scope.users === 0) openScopes.delete(scope.mark);
    }
  });
}

/**
 * Run `fn` inside a transaction scoped to `accountId`: `SET LOCAL ROLE app` +
 * `set_config('app.current_account', accountId, true)`. The account id must come from a verified
 * session/JWT — never from request params. An empty id is refused outright (never run unscoped).
 */
export async function withTenant<T>(
  db: Transactor,
  accountId: string,
  fn: (tx: TenantExecutor) => Promise<T>,
): Promise<T> {
  if (accountId.length === 0) {
    throw new TenancyError(
      "Refusing to run a tenant query without an account id",
    );
  }
  return runInScope(db, TENANT_GUC, accountId, USER_GUC, fn);
}

/**
 * Run `fn` inside a transaction scoped to a USER (not an account): binds `app.current_user` + `SET
 * LOCAL ROLE app`. The ONLY sanctioned use is the identity→account bootstrap — a signed-in user
 * reading their own `account_member` rows across accounts to resolve which accounts they belong to.
 * Fail-closed like `withTenant`: an empty user id is refused, and a table without a matching
 * `user_id` policy clause returns nothing. The user id must come from a verified session, never a
 * request param.
 */
export async function withUser<T>(
  db: Transactor,
  userId: string,
  fn: (tx: TenantExecutor) => Promise<T>,
): Promise<T> {
  if (userId.length === 0) {
    throw new TenancyError(
      "Refusing to run a user-scoped query without a user id",
    );
  }
  return runInScope(db, USER_GUC, userId, TENANT_GUC, fn);
}

export interface TenantPolicyOptions {
  /** The tenant-key column. Default `account_id`. */
  column?: string;
  /** The role policies apply to (it must NOT be a superuser / BYPASSRLS). Default `app`. */
  role?: string;
}

// Names go into DDL as text, because Postgres takes no parameters there. The table has to be a plain
// name: it also becomes the start of the policy's name. A column or role may be double-quoted, and a
// column may carry a cast (`account_id::text`, for a uuid column).
const TABLE_NAME = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const ROLE_NAME = /^(?:[\p{L}_][\p{L}\p{N}_$]*|"[^"\p{Cc}]+")$/u;
const COLUMN_NAME =
  /^(?:[\p{L}_][\p{L}\p{N}_$]*|"[^"\p{Cc}]+")(?:::[\p{L}_][\p{L}\p{N}_]*)?$/u;

function assertSqlName(what: string, name: string, pattern: RegExp): void {
  if (!pattern.test(name)) {
    throw new ValidationError(
      `buildTenantPolicySql: ${what} is not a valid SQL name: ${JSON.stringify(name)}`,
    );
  }
}

/**
 * SQL that makes `table` fail-closed tenant-isolated: ENABLE + **FORCE** RLS, GRANT CRUD to the app
 * role, and a policy that admits a row only when its tenant column equals the bound GUC. Emitted
 * into the table's migration so a tenant table can never ship without it.
 *
 * The GUC read is wrapped in `NULLIF(..., '')` (pgbouncer/pooler hardening): a pooled connection
 * that resets custom GUCs to `''` instead of fully unsetting them (a known transaction-pooling
 * behavior — some poolers' reset query converges a custom parameter to its declared default rather
 * than removing it) would otherwise compare `column = ''` — a coincidental deny only for as long as
 * no row's tenant column is literally the empty string. `NULLIF` folds `''` to `NULL` first, so the
 * comparison is always `NULL` (deny) regardless of what any row's column value happens to be.
 *
 * Anything but a name throws a `ValidationError`, also a table with a schema (`public.docs`): set the
 * `search_path` instead.
 */
export function buildTenantPolicySql(
  table: string,
  { column = "account_id", role = "app" }: TenantPolicyOptions = {},
): string {
  assertSqlName("table", table, TABLE_NAME);
  assertSqlName("column", column, COLUMN_NAME);
  assertSqlName("role", role, ROLE_NAME);
  const guc = `NULLIF(current_setting('${TENANT_GUC}', true), '')`;
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${role};`,
    `CREATE POLICY ${table}_tenant_isolation ON ${table}`,
    `  USING (${column} = ${guc})`,
    `  WITH CHECK (${column} = ${guc});`,
  ].join("\n");
}

// The cross-tenant admin-WRITE seam (ADMIN_WRITE_ROLE, ADMIN_WRITE_ROLE_BOOTSTRAP_SQL,
// buildAdminWritePolicySql, buildAdminSelectPolicySql, withAdminWrite, AdminWritePolicyOptions)
// moved to @caisson-sh/org-controls. This open package keeps ONLY the adopter tenant-isolation
// floor (withTenant/withUser + buildTenantPolicySql); the operator control plane imports the
// admin-write layer from org-controls.
