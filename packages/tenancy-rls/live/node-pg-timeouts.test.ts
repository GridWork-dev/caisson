// Run only against a disposable, loopback PostgreSQL 16 instance with the fixture
// database and role below. Supply its port via CAISSON_PG16_FIXTURE_PORT.
import { expect, test } from "bun:test";
import { Pool } from "pg";
import { createPgTransactor } from "../src/node-pg.ts";
import type { TenantExecutor } from "../src/rls.ts";

const port = process.env.CAISSON_PG16_FIXTURE_PORT;
const companySql =
  "SELECT nullif(current_setting('app.current_account', true), '') AS company";
const bindCompanySql = "SELECT set_config('app.current_account', $1, true)";

async function company(tx: TenantExecutor): Promise<string | null | undefined> {
  return (await tx.query<{ company: string | null }>(companySql)).rows[0]
    ?.company;
}

test.skipIf(port === undefined)(
  "PostgreSQL 16 keeps both pool slots clean after statement timeouts during a query and COMMIT",
  async () => {
    const pool = new Pool({
      host: "127.0.0.1",
      port: Number(port),
      database: "rollback_fixture",
      user: "rollback_fixture",
      password: "rollback-fixture-only",
      ssl: false,
      max: 2,
      query_timeout: 700,
      connectionTimeoutMillis: 3000,
    });
    const tx = createPgTransactor(pool);
    try {
      const observer = await pool.connect();
      try {
        const version = await observer.query<{ server_version: string }>(
          "SHOW server_version",
        );
        expect(version.rows[0]?.server_version).toMatch(/^16\./);
        await observer.query(`
          DROP TABLE IF EXISTS delayed_commit;
          CREATE OR REPLACE FUNCTION delay_on_commit() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            PERFORM pg_advisory_xact_lock(14160);
            RAISE EXCEPTION 'fixture commit cancelled';
            RETURN NEW;
          END;
          $$;
          CREATE TABLE delayed_commit (company text);
          CREATE CONSTRAINT TRIGGER delay_commit
            AFTER INSERT ON delayed_commit DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW EXECUTE FUNCTION delay_on_commit();
        `);

        await observer.query("BEGIN");
        await observer.query(bindCompanySql, ["company-control"]);
        await observer.query("SELECT pg_advisory_xact_lock(14160)");
        for (const phase of ["query", "commit"]) {
          let failedPid: number | undefined;
          let callbackFinished = false;
          const pending = tx.transaction(async (t) => {
            const pid = await t.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            );
            failedPid = pid.rows[0]?.pid;
            expect(await company(t)).toBeNull();
            await t.query(bindCompanySql, ["company-before"]);
            expect(await company(t)).toBe("company-before");
            if (phase === "query") {
              await t.exec("SET LOCAL statement_timeout = '250ms'");
              await t.exec("SELECT pg_sleep(2)");
            } else {
              await t.exec(
                "INSERT INTO delayed_commit VALUES ('company-before')",
              );
            }
            callbackFinished = true;
          });
          if (phase === "query") {
            await expect(pending).rejects.toMatchObject({
              code: "57014",
              message: "canceling statement due to statement timeout",
            });
          } else {
            // PostgreSQL disables its statement timer before finishing COMMIT.
            // The held lock keeps COMMIT blocked through both driver read deadlines.
            await expect(pending).rejects.toThrow("Query read timeout");
          }
          expect(callbackFinished).toBe(phase === "commit");
          expect(failedPid).toBeDefined();
          if (phase === "query") {
            expect(pool.totalCount).toBe(2);
            const activity = await observer.query(
              "SELECT state, xact_start FROM pg_stat_activity WHERE pid = $1",
              [failedPid],
            );
            expect(activity.rows).toEqual([
              { state: "idle", xact_start: null },
            ]);
          } else {
            expect(pool.totalCount).toBe(1);
          }
          await tx.transaction(async (t) => {
            const pid = await t.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            );
            if (phase === "query") expect(pid.rows[0]?.pid).toBe(failedPid);
            else expect(pid.rows[0]?.pid).not.toBe(failedPid);
            expect(await company(t)).toBeNull();
            await t.query(bindCompanySql, ["company-after"]);
            expect(await company(t)).toBe("company-after");
            expect(
              (await t.query("SELECT * FROM delayed_commit")).rows,
            ).toEqual([]);
          });
          expect((await observer.query(companySql)).rows).toEqual([
            { company: "company-control" },
          ]);
          // pg_stat_activity snapshots are transaction-local. Refresh before the next timeout.
          await observer.query("SELECT pg_stat_clear_snapshot()");
        }
        await observer.query("ROLLBACK");
        expect((await observer.query(companySql)).rows).toEqual([
          { company: null },
        ]);
        await observer.query(
          "DROP TABLE delayed_commit; DROP FUNCTION delay_on_commit()",
        );
      } finally {
        // On assertion failure discard this client rather than pooling an open transaction.
        observer.release(true);
      }
    } finally {
      await pool.end();
    }
  },
);
