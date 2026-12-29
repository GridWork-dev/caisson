// The P1 exit-gate proof: RLS fails closed under a missing filter. Runs the real `withTenant`
// against PGlite — the same SET ROLE + SET LOCAL path production uses.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
// PGlite under CI runner load regularly crosses the 5s default; repo-wide standard treatment.
setDefaultTimeout(30_000);
import { newTestPg, type TestPg } from "@caisson-sh/testing";
import { TenancyError } from "@caisson-sh/kernel";
import {
  buildTenantPolicySql,
  TENANT_GUC,
  USER_GUC,
  withTenant,
  withUser,
  type TenantExecutor,
  type Transactor,
} from "./index.ts";

let tp: TestPg;

beforeAll(async () => {
  tp = await newTestPg();
  await tp.exec(`
    CREATE TABLE document (
      id text PRIMARY KEY,
      account_id text NOT NULL,
      title text NOT NULL
    );
    ${buildTenantPolicySql("document")}
    INSERT INTO document VALUES
      ('d1', 'acct_a', 'A-private'),
      ('d2', 'acct_a', 'A-second'),
      ('d3', 'acct_b', 'B-private');
  `);
});

afterAll(async () => {
  await tp.close();
});

describe("withTenant + fail-closed RLS", () => {
  test("scopes a SELECT to the active account", async () => {
    const rows = await withTenant(tp.pg, "acct_a", async (tx) => {
      const r = await tx.query<{ id: string }>(
        `SELECT id FROM document ORDER BY id`,
      );
      return r.rows.map((x) => x.id);
    });
    expect(rows).toEqual(["d1", "d2"]);
  });

  test("a query that FORGETS its WHERE still returns only the tenant's rows", async () => {
    // The whole point of RLS: the app layer can omit the filter and not leak.
    const count = await withTenant(tp.pg, "acct_b", async (tx) => {
      const r = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM document`,
      );
      return r.rows[0]?.n;
    });
    expect(count).toBe(1); // only d3, never the acct_a rows
  });

  test("code that forgets withTenant entirely sees nothing (no GUC bound)", async () => {
    const count = await tp.asAppNoTenant(async (tx) => {
      const r = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM document`,
      );
      return r.rows[0]?.n;
    });
    expect(count).toBe(0);
  });

  test("a tenant cannot read another tenant even by explicit id", async () => {
    const count = await withTenant(tp.pg, "acct_a", async (tx) => {
      const r = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM document WHERE account_id = 'acct_b'`,
      );
      return r.rows[0]?.n;
    });
    expect(count).toBe(0);
  });

  test("a tenant cannot INSERT a row for another tenant (WITH CHECK)", async () => {
    await expect(
      withTenant(tp.pg, "acct_a", async (tx) => {
        await tx.query(`INSERT INTO document VALUES ('x', 'acct_b', 'forged')`);
      }),
    ).rejects.toThrow();
  });

  test("withTenant refuses an empty account id", async () => {
    await expect(
      withTenant(tp.pg, "", async () => undefined),
    ).rejects.toBeInstanceOf(TenancyError);
  });
});

describe("a scope left over on the connection", () => {
  test("is emptied by withTenant and withUser, and stays unset when there is none", async () => {
    const db = await newTestPg();
    await db.exec(`
      CREATE TABLE seat (account_id text NOT NULL, user_id text NOT NULL);
      INSERT INTO seat VALUES ('acct_a', 'user_a'), ('acct_b', 'user_b');
      ALTER TABLE seat ENABLE ROW LEVEL SECURITY;
      ALTER TABLE seat FORCE ROW LEVEL SECURITY;
      GRANT SELECT ON seat TO app;
      CREATE POLICY seat_read ON seat FOR SELECT USING (
        account_id = NULLIF(current_setting('${TENANT_GUC}', true), '')
        OR user_id = NULLIF(current_setting('${USER_GUC}', true), ''));
    `);
    const accounts = async (tx: TenantExecutor): Promise<string[]> =>
      (
        await tx.query<{ account_id: string }>(
          `SELECT account_id FROM seat ORDER BY account_id`,
        )
      ).rows.map((row) => row.account_id);
    const setting = async (
      tx: TenantExecutor,
      guc: string,
    ): Promise<string | null | undefined> =>
      (
        await tx.query<{ v: string | null }>(
          `SELECT current_setting($1, true) AS v`,
          [guc],
        )
      ).rows[0]?.v;

    expect(
      await withTenant(db.pg, "acct_a", (tx) => setting(tx, USER_GUC)),
    ).toBeNull();

    await db.exec(`SELECT set_config('${USER_GUC}', 'user_b', false)`);
    expect(await withTenant(db.pg, "acct_a", accounts)).toEqual(["acct_a"]);

    await db.exec(`SELECT set_config('${TENANT_GUC}', 'acct_a', false)`);
    expect(await withUser(db.pg, "user_b", accounts)).toEqual(["acct_b"]);
    await db.close();
  });
});

describe("a Transactor that uses savepoints on one connection", () => {
  /** `transaction()` is a savepoint of `outer`, and an error rolls back to it, as in most ORMs. */
  function savepoints(outer: TenantExecutor): Transactor {
    let count = 0;
    return {
      async transaction(fn) {
        const name = `sp_${String(++count)}`;
        await outer.exec(`SAVEPOINT ${name}`);
        try {
          return await fn(outer);
        } catch (error) {
          await outer.exec(`ROLLBACK TO SAVEPOINT ${name}`);
          throw error;
        }
      },
    };
  }
  const ids = async (tx: TenantExecutor): Promise<string[]> =>
    (
      await tx.query<{ id: string }>(`SELECT id FROM document ORDER BY id`)
    ).rows.map((row) => row.id);
  const OWN: Readonly<Record<string, readonly string[]>> = {
    acct_a: ["d1", "d2"],
    acct_b: ["d3"],
  };

  test("refuses a scope for somebody else inside an open one, and that one as well", async () => {
    await tp.pg.transaction(async (outer) => {
      const db = savepoints(outer);
      for (const inner of [
        () => withTenant(db, "acct_b", ids),
        () => withUser(db, "user_1", ids),
      ]) {
        const work = withTenant(db, "acct_a", async (tx) => {
          expect(await ids(tx)).toEqual(["d1", "d2"]);
          await expect(inner()).rejects.toBeInstanceOf(TenancyError);
          await expect(ids(tx)).rejects.toBeInstanceOf(TenancyError);
          return "done";
        });
        await expect(work).rejects.toBeInstanceOf(TenancyError);
      }
    });
  });

  for (const [first, second] of [
    ["acct_a", "acct_b"],
    ["acct_b", "acct_a"],
  ] as const) {
    for (const earlier of [undefined, first, second]) {
      test(`scopes for ${first} and ${second} started at the same moment never see each other's rows (earlier scope: ${earlier ?? "none"})`, async () => {
        await tp.pg.transaction(async (outer) => {
          const db = savepoints(outer);
          if (earlier !== undefined) await withTenant(db, earlier, ids);
          const strange: string[] = [];
          const work = (account: string) =>
            withTenant(db, account, async (tx) => {
              for (let round = 0; round < 3; round += 1) {
                const rows = await ids(tx);
                if (String(rows) !== String(OWN[account])) {
                  strange.push(`${account} saw ${String(rows)}`);
                }
                await Bun.sleep(5);
              }
            });
          const results = await Promise.allSettled([work(first), work(second)]);
          expect(strange).toEqual([]);
          const refused = results.filter((r) => r.status === "rejected");
          expect(refused).not.toHaveLength(0);
          for (const { reason } of refused) {
            expect(reason).toBeInstanceOf(TenancyError);
          }
        });
      });
    }
  }

  test("takes the same scope inside or next to an open one, and another one after they have ended", async () => {
    await tp.pg.transaction(async (outer) => {
      const db = savepoints(outer);
      await withTenant(db, "acct_a", async (tx) => {
        expect(await withTenant(db, "acct_a", ids)).toEqual(["d1", "d2"]);
        expect(await ids(tx)).toEqual(["d1", "d2"]);
      });
      expect(await withTenant(db, "acct_b", ids)).toEqual(["d3"]);
      // The scope whose binding both use ends first; the other one still counts as open.
      const slow = Promise.withResolvers<void>();
      const quickScope = withTenant(db, "acct_a", ids);
      const slowScope = withTenant(db, "acct_a", async () => slow.promise);
      expect(await quickScope).toEqual(["d1", "d2"]);
      await expect(withTenant(db, "acct_b", ids)).rejects.toBeInstanceOf(
        TenancyError,
      );
      slow.resolve();
      await expect(slowScope).rejects.toBeInstanceOf(TenancyError);
      expect(await withTenant(db, "acct_b", ids)).toEqual(["d3"]);
    });
  });
});

describe("buildTenantPolicySql on a generated column", () => {
  test("isolates rows whose account id is part of another column", async () => {
    // The way out for `meta->>'account_id'` and other expressions, which are no column names.
    await tp.exec(`
      CREATE TABLE event (
        id text PRIMARY KEY,
        meta jsonb NOT NULL,
        account_id text GENERATED ALWAYS AS (lower(meta->>'account_id')) STORED
      );
      ${buildTenantPolicySql("event")}
      INSERT INTO event (id, meta) VALUES
        ('e1', '{"account_id":"ACCT_A"}'), ('e2', '{"account_id":"acct_b"}');
    `);
    const insert = (id: string, account: string) =>
      withTenant(tp.pg, "acct_a", async (tx) => {
        await tx.query(`INSERT INTO event (id, meta) VALUES ($1, $2::jsonb)`, [
          id,
          JSON.stringify({ account_id: account }),
        ]);
        return (await tx.query(`SELECT id FROM event ORDER BY id`)).rows;
      });
    expect(await insert("e3", "acct_a")).toEqual([{ id: "e1" }, { id: "e3" }]);
    await expect(insert("e4", "acct_b")).rejects.toThrow("row-level security");
  });
});

describe("role pre-flight guard", () => {
  // Each test gets its OWN TestPg, because roles belong to the whole server.

  test("a SUPERUSER app role is rejected before it ever touches data", async () => {
    const misconfigured = await newTestPg();
    await misconfigured.exec(`ALTER ROLE app SUPERUSER`);
    await expect(
      withTenant(misconfigured.pg, "acct_a", async () => undefined),
    ).rejects.toBeInstanceOf(TenancyError);
    await misconfigured.close();
  });

  test("a BYPASSRLS app role is rejected before it ever touches data", async () => {
    const misconfigured = await newTestPg();
    await misconfigured.exec(`ALTER ROLE app BYPASSRLS`);
    await expect(
      withTenant(misconfigured.pg, "acct_a", async () => undefined),
    ).rejects.toBeInstanceOf(TenancyError);
    await misconfigured.close();
  });

  test("a role that gets more rights later is rejected in the next transaction", async () => {
    const db = await newTestPg();
    const work = () => withTenant(db.pg, "acct_a", async () => "done");
    expect(await work()).toBe("done");
    for (const right of ["BYPASSRLS", "SUPERUSER"]) {
      await db.exec(`ALTER ROLE app ${right}`);
      await expect(work()).rejects.toBeInstanceOf(TenancyError);
      await db.exec(`ALTER ROLE app NO${right}`);
      expect(await work()).toBe("done");
    }
    await db.close();
  });

  test("a missing app role is rejected", async () => {
    const db = await newTestPg();
    await db.exec(`ALTER ROLE app RENAME TO other_app`);
    await expect(
      withTenant(db.pg, "acct_a", async () => undefined),
    ).rejects.toBeInstanceOf(TenancyError);
    await db.close();
  });
});
