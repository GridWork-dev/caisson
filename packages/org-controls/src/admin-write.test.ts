// The security proof for the cross-tenant admin WRITE seam (Fork AM-2 = B), moved here with the
// seam it tests. The `admin_write` role can INSERT/UPDATE any tenant's row, while the adopter `app`
// role stays fail-closed tenant-isolated — DB-level separation, not app convention. If the `TO
// admin_write` scoping ever regressed into `app`, the "app cannot cross tenants" assertions below
// fail. `buildTenantPolicySql` + `withTenant` are the still-open @caisson-sh/tenancy-rls floor; the
// admin-write builders + `withAdminWrite` are the carve under test (./admin-write.ts).
import { test, expect } from "bun:test";
import { TenancyError, ValidationError } from "@caisson-sh/kernel";
import { newTestPg, type TestPg } from "@caisson-sh/testing";
import {
  buildTenantPolicySql,
  withTenant,
  type Transactor,
} from "@caisson-sh/tenancy-rls";
import {
  ADMIN_WRITE_ROLE_BOOTSTRAP_SQL,
  buildAdminSelectPolicySql,
  buildAdminWritePolicySql,
  withAdminWrite,
} from "./admin-write.ts";

interface Row {
  id: string;
  account_id: string;
  val: string;
}

/** A PGlite (via the shared harness — `app` already provisioned) with `admin_write` added and one
 * tenant table carrying BOTH the `app` isolation policy and the `admin_write` cross-tenant policy. */
async function seeded(): Promise<TestPg> {
  const tp = await newTestPg();
  await tp.exec(ADMIN_WRITE_ROLE_BOOTSTRAP_SQL);
  await tp.exec(
    `CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);`,
  );
  await tp.exec(buildTenantPolicySql("thing"));
  await tp.exec(buildAdminWritePolicySql("thing"));
  await tp.exec(
    `INSERT INTO thing (id, account_id, val) VALUES
       ('a1', 'tenant-a', 'seed-a'), ('b1', 'tenant-b', 'seed-b');`,
  );
  return tp;
}

test("app role CANNOT write another tenant's row (WITH CHECK is fail-closed)", async () => {
  const tp = await seeded();
  const db = tp.pg as unknown as Transactor;
  // Bound to tenant-a, an attempt to insert a tenant-b row is refused by the app policy WITH CHECK.
  await expect(
    withTenant(db, "tenant-a", (tx) =>
      tx.query(
        `INSERT INTO thing (id, account_id, val) VALUES ('x', 'tenant-b', 'evil')`,
      ),
    ),
  ).rejects.toThrow();
  // Ground truth: nothing landed under tenant-b beyond the seed.
  const rows = await tp.query<Row>(
    `SELECT id FROM thing WHERE account_id = 'tenant-b'`,
  );
  expect(rows.map((r) => r.id)).toEqual(["b1"]);
  await tp.close();
});

test("admin_write role CAN write across tenants (cross-tenant policy allows it)", async () => {
  const tp = await seeded();
  const db = tp.pg as unknown as Transactor;
  // One withAdminWrite call writes to TWO different tenants — the locked cross-tenant policy.
  await withAdminWrite(db, async (tx) => {
    await tx.query(
      `INSERT INTO thing (id, account_id, val) VALUES ('g1', 'tenant-a', 'comp-a')`,
    );
    await tx.query(
      `INSERT INTO thing (id, account_id, val) VALUES ('g2', 'tenant-b', 'comp-b')`,
    );
    await tx.query(`UPDATE thing SET val = 'touched' WHERE id = 'b1'`);
  });
  const rows = await tp.query<Row>(
    `SELECT id, account_id, val FROM thing ORDER BY id`,
  );
  expect(rows).toEqual([
    { id: "a1", account_id: "tenant-a", val: "seed-a" },
    { id: "b1", account_id: "tenant-b", val: "touched" },
    { id: "g1", account_id: "tenant-a", val: "comp-a" },
    { id: "g2", account_id: "tenant-b", val: "comp-b" },
  ]);
  await tp.close();
});

test("admin_write reads across every tenant; app stays scoped to its own", async () => {
  const tp = await seeded();
  const db = tp.pg as unknown as Transactor;
  const seenByAdmin = await withAdminWrite(db, (tx) =>
    tx.query<Row>(`SELECT account_id FROM thing ORDER BY account_id`),
  );
  expect(new Set(seenByAdmin.rows.map((r) => r.account_id))).toEqual(
    new Set(["tenant-a", "tenant-b"]),
  );
  const seenByApp = await withTenant(db, "tenant-a", (tx) =>
    tx.query<Row>(`SELECT account_id FROM thing`),
  );
  expect(seenByApp.rows.every((r) => r.account_id === "tenant-a")).toBe(true);
  await tp.close();
});

test("buildAdminSelectPolicySql grants admin_write cross-tenant SELECT but NOT write", async () => {
  const tp = await newTestPg();
  await tp.exec(ADMIN_WRITE_ROLE_BOOTSTRAP_SQL);
  await tp.exec(
    `CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);`,
  );
  await tp.exec(buildTenantPolicySql("thing"));
  // The SELECT-only variant, not buildAdminWritePolicySql — the blast-radius fix under test.
  await tp.exec(buildAdminSelectPolicySql("thing"));
  await tp.exec(
    `INSERT INTO thing (id, account_id, val) VALUES ('a1', 'tenant-a', 'seed-a');`,
  );
  const db = tp.pg as unknown as Transactor;
  // admin_write CAN read cross-tenant under the SELECT-only policy.
  const seen = await withAdminWrite(db, (tx) =>
    tx.query<{ account_id: string }>(`SELECT account_id FROM thing`),
  );
  expect(seen.rows).toEqual([{ account_id: "tenant-a" }]);
  // admin_write CANNOT write under it — no INSERT grant, no WITH CHECK policy for this role.
  await expect(
    withAdminWrite(db, (tx) =>
      tx.query(
        `INSERT INTO thing (id, account_id, val) VALUES ('x', 'tenant-b', 'evil')`,
      ),
    ),
  ).rejects.toThrow();
  const rows = await tp.query<Row>(`SELECT id FROM thing`);
  expect(rows.map((r) => r.id)).toEqual(["a1"]);
  await tp.close();
});

test("org-controls' own role guard vets admin_write even after tenancy-rls vetted app on the same db", async () => {
  // `withTenant` (tenancy-rls) and `withAdminWrite` (org-controls) each check the role they assume.
  const tp = await seeded();
  const db = tp.pg as unknown as Transactor;
  await withTenant(db, "tenant-a", (tx) => tx.query(`SELECT 1`));
  const ok = await withAdminWrite(db, (tx) =>
    tx.query<{ n: number }>(`SELECT 1 AS n`),
  );
  expect(ok.rows[0]?.n).toBe(1);
  await tp.close();
});

test("a role that gains BYPASSRLS or SUPERUSER between two calls is refused on the second", async () => {
  const tp = await seeded();
  const db = tp.pg as unknown as Transactor;
  const write = () =>
    withAdminWrite(db, (tx) =>
      tx.query(`UPDATE thing SET val = val || '!' WHERE id = 'b1'`),
    );
  await write();
  for (const right of ["BYPASSRLS", "SUPERUSER"]) {
    await tp.exec(`ALTER ROLE admin_write ${right}`);
    await expect(write()).rejects.toThrow(TenancyError);
    // Taken back, the next call works again.
    await tp.exec(`ALTER ROLE admin_write NO${right}`);
    await write();
  }
  const rows = await tp.query<Row>(`SELECT val FROM thing WHERE id = 'b1'`);
  expect(rows).toEqual([{ val: "seed-b!!!" }] as Row[]);
  await tp.close();
});

test("the policy builders take names only, never other SQL", () => {
  for (const build of [buildAdminWritePolicySql, buildAdminSelectPolicySql]) {
    for (const name of [
      "thing; DROP TABLE thing",
      "public.thing",
      'a"b',
      '"a\nb"',
      '"a\0b"',
      "",
    ]) {
      expect(() => build(name)).toThrow(ValidationError);
      expect(() => build("thing", { role: name })).toThrow(ValidationError);
    }
    expect(build("Thing_1", { role: '"admin-write"' })).toContain(
      'TO "admin-write"',
    );
  }
});

test("a login role that inherits admin_write sees nothing and cannot write when withTenant is omitted", async () => {
  const tp = await seeded();
  await tp.exec(`
    CREATE ROLE app_login LOGIN INHERIT;
    GRANT app, admin_write TO app_login;
  `);

  // Running as app_login directly (no SET LOCAL ROLE admin_write, no withTenant):
  // RLS policy requires current_user = 'admin_write', so the inheriting login sees 0 rows
  // and cannot update or insert cross-tenant rows.
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE app_login`);
    const seen = await tx.query<Row>(`SELECT id, account_id, val FROM thing`);
    expect(seen.rows).toEqual([]);
    const updated = await tx.query<Row>(
      `UPDATE thing SET val = 'leaked' RETURNING id, account_id, val`,
    );
    expect(updated.rows).toEqual([]);
    await expect(
      tx.query(
        `INSERT INTO thing (id, account_id, val) VALUES ('x', 'tenant-b', 'evil')`,
      ),
    ).rejects.toThrow();
  });

  // Ground truth: seeded rows untouched.
  const rows = await tp.query<Row>(
    `SELECT id, account_id, val FROM thing ORDER BY id`,
  );
  expect(rows).toEqual([
    { id: "a1", account_id: "tenant-a", val: "seed-a" },
    { id: "b1", account_id: "tenant-b", val: "seed-b" },
  ]);

  // Same guarantee under buildAdminSelectPolicySql.
  await tp.exec(buildAdminSelectPolicySql("thing"));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE app_login`);
    const seen = await tx.query<Row>(`SELECT id, account_id, val FROM thing`);
    expect(seen.rows).toEqual([]);
  });

  await tp.close();
});

test("mixed-case role names (e.g. Staff) fold to lowercase so the role still sees rows under Postgres", async () => {
  const tp = await newTestPg();
  await tp.exec(`CREATE ROLE Staff NOLOGIN`);
  await tp.exec(
    `CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);`,
  );
  await tp.exec(buildTenantPolicySql("thing"));
  await tp.exec(buildAdminWritePolicySql("thing", { role: "Staff" }));
  await tp.exec(
    `INSERT INTO thing (id, account_id, val) VALUES ('a1', 'tenant-a', 'seed-a'), ('b1', 'tenant-b', 'seed-b');`,
  );

  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE Staff`);
    const seen = await tx.query<Row>(
      `SELECT id, account_id, val FROM thing ORDER BY id`,
    );
    expect(seen.rows).toHaveLength(2);
  });

  await tp.exec(buildAdminSelectPolicySql("thing", { role: "Staff" }));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE Staff`);
    const seen = await tx.query<Row>(
      `SELECT id, account_id, val FROM thing ORDER BY id`,
    );
    expect(seen.rows).toHaveLength(2);
  });

  await tp.close();
});

test("quoted role names keep quotes after TO/FROM and compare current_user with the inner text", async () => {
  const writeSql = buildAdminWritePolicySql("thing", {
    role: '"admin-write"',
  });
  expect(writeSql).toContain('TO "admin-write"');
  expect(writeSql).toContain("USING (current_user = 'admin-write')");
  expect(writeSql).toContain("WITH CHECK (current_user = 'admin-write')");

  const selectSql = buildAdminSelectPolicySql("thing", {
    role: '"Admin-Write"',
  });
  expect(selectSql).toContain('TO "Admin-Write"');
  expect(selectSql).toContain('FROM "Admin-Write"');
  expect(selectSql).toContain("USING (current_user = 'Admin-Write')");

  const tp = await newTestPg();
  await tp.exec(`
    CREATE ROLE "admin-write" NOLOGIN;
    CREATE ROLE "Admin-Write" NOLOGIN;
    CREATE ROLE app_login LOGIN INHERIT;
    GRANT "admin-write", "Admin-Write" TO app_login;
    CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);
  `);
  await tp.exec(buildTenantPolicySql("thing"));
  await tp.exec(writeSql);
  await tp.exec(
    `INSERT INTO thing (id, account_id, val) VALUES ('a1', 'tenant-a', 'seed-a'), ('b1', 'tenant-b', 'seed-b');`,
  );

  // Quoted role sees and writes across tenants; inheriting login sees nothing.
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE "admin-write"`);
    const seen = await tx.query<Row>(
      `SELECT id, account_id, val FROM thing ORDER BY id`,
    );
    expect(seen.rows).toHaveLength(2);
    await tx.query(`UPDATE thing SET val = 'updated' WHERE id = 'b1'`);
  });
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE app_login`);
    const seen = await tx.query<Row>(`SELECT id FROM thing`);
    expect(seen.rows).toEqual([]);
  });

  // Mixed-case quoted role preserves case in Postgres current_user.
  await tp.exec(selectSql);
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE "Admin-Write"`);
    const seen = await tx.query<Row>(
      `SELECT id, account_id, val FROM thing ORDER BY id`,
    );
    expect(seen.rows).toHaveLength(2);
  });
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE app_login`);
    const seen = await tx.query<Row>(`SELECT id FROM thing`);
    expect(seen.rows).toEqual([]);
  });

  await tp.close();
});

test("role names never allow SQL injection via quotes inside quotes, semicolons, or zero bytes", () => {
  const maliciousRoles = [
    '"a""b"',
    '"a"b"',
    '"a\'b"',
    '"admin\'; DROP TABLE thing; --"',
    'a"b',
    "admin_write; DROP TABLE thing",
    '"admin; DROP TABLE thing"',
    "admin\0write",
    '"a\0b"',
    '"a\nb"',
    '"a\\b"',
    '""',
    "",
  ];
  for (const build of [buildAdminWritePolicySql, buildAdminSelectPolicySql]) {
    for (const role of maliciousRoles) {
      expect(() => build("thing", { role })).toThrow(ValidationError);
    }
  }
});

test("the write builder replaces an older read policy, so an inheriting login sees nothing", async () => {
  const tp = await newTestPg();
  await tp.exec(`
    CREATE ROLE admin_write NOLOGIN;
    CREATE ROLE app_login LOGIN INHERIT;
    GRANT admin_write TO app_login;
    CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);
    INSERT INTO thing (id, account_id, val) VALUES ('a1', 'tenant-a', 'seed-a');
  `);
  await tp.exec(buildTenantPolicySql("thing"));
  // The policy as 0.4.x created it.
  await tp.exec(
    `CREATE POLICY thing_admin_select ON thing FOR SELECT TO admin_write USING (true);`,
  );
  await tp.exec(buildAdminWritePolicySql("thing"));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE app_login`);
    const seen = await tx.query<Row>(`SELECT id FROM thing`);
    expect(seen.rows).toEqual([]);
  });
  await tp.close();
});

test("the name public is refused, because Postgres reads it as every role", () => {
  for (const build of [buildAdminWritePolicySql, buildAdminSelectPolicySql]) {
    for (const role of ["public", "PUBLIC", '"public"']) {
      expect(() => build("thing", { role })).toThrow(ValidationError);
    }
  }
});

test("applying either staff policy removes the other on the same table, even for a different role", async () => {
  const tp = await newTestPg();
  await tp.exec(`
    CREATE ROLE staff_read NOLOGIN;
    CREATE ROLE staff_write NOLOGIN;
    CREATE TABLE thing (id text PRIMARY KEY, account_id text NOT NULL, val text);
    INSERT INTO thing (id, account_id, val) VALUES ('a1', 'tenant-a', 'seed-a'), ('b1', 'tenant-b', 'seed-b');
  `);
  await tp.exec(buildTenantPolicySql("thing"));

  // 1) Read policy for staff_read -> staff_read sees both tenants.
  await tp.exec(buildAdminSelectPolicySql("thing", { role: "staff_read" }));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE staff_read`);
    const seen = await tx.query<Row>(`SELECT id FROM thing ORDER BY id`);
    expect(seen.rows.map((r) => r.id)).toEqual(["a1", "b1"]);
  });

  // 2) Write policy for staff_write drops thing_admin_select -> staff_write reads/writes, staff_read sees nothing.
  await tp.exec(buildAdminWritePolicySql("thing", { role: "staff_write" }));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE staff_write`);
    const seen = await tx.query<Row>(`SELECT id FROM thing ORDER BY id`);
    expect(seen.rows.map((r) => r.id)).toEqual(["a1", "b1"]);
    await tx.query(`UPDATE thing SET val = 'w' WHERE id = 'b1'`);
  });
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE staff_read`);
    const seen = await tx.query<Row>(`SELECT id FROM thing`);
    expect(seen.rows).toEqual([]);
  });

  // 3) Re-applying read policy for staff_read drops thing_admin_write -> staff_read sees rows, staff_write sees nothing.
  await tp.exec(buildAdminSelectPolicySql("thing", { role: "staff_read" }));
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE staff_read`);
    const seen = await tx.query<Row>(`SELECT id FROM thing ORDER BY id`);
    expect(seen.rows.map((r) => r.id)).toEqual(["a1", "b1"]);
  });
  await tp.pg.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE staff_write`);
    const seen = await tx.query<Row>(`SELECT id FROM thing`);
    expect(seen.rows).toEqual([]);
  });

  await tp.close();
});
