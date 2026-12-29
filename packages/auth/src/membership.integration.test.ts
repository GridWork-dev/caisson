// Org account model, session-resolution half only. This suite is the regression proof that a login
// resolves accounts with ZERO @caisson-sh/org-controls involvement: it imports only the open
// session-resolution surface (`resolveUserAccounts` / `ensurePersonalAccount` /
// `selectActiveAccount`) — never the carved MANAGE surface — and every assertion is the exact
// getSession() path (apps/site lib/auth.ts). If org-controls ever became load-bearing on login,
// this file would fail to compile (it does not depend on that package at all). The MANAGE-surface
// tests (list/add/owner-authz) moved to packages/org-controls/src/membership.test.ts.
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
// PGlite under CI runner load regularly crosses the 5s default; repo-wide standard treatment.
setDefaultTimeout(30_000);
import { newTestPg, type TestPg } from "@caisson-sh/testing";

import {
  TENANT_GUC,
  USER_GUC,
  withTenant,
  withUser,
} from "@caisson-sh/tenancy-rls";
import {
  ACCOUNT_MEMBER_POLICY_MIGRATION_SQL,
  ACCOUNT_MEMBER_SCHEMA_SQL,
  ensurePersonalAccount,
  resolveUserAccounts,
  selectActiveAccount,
} from "./index.ts";
import type { AccountMembership } from "./membership.ts";

let tp: TestPg;

async function freshSchema(): Promise<void> {
  await tp.exec(`DROP TABLE IF EXISTS account_member;`);
  await tp.exec(ACCOUNT_MEMBER_SCHEMA_SQL);
}

beforeEach(async () => {
  if (!tp) tp = await newTestPg();
  await freshSchema();
});

afterAll(async () => {
  await tp.close();
});

describe("session resolution needs zero org-controls (login path)", () => {
  test("first sign-in creates a personal account (idempotent)", async () => {
    await ensurePersonalAccount(tp.pg, "user_a");
    await ensurePersonalAccount(tp.pg, "user_a"); // second call is a no-op
    expect(await resolveUserAccounts(tp.pg, "user_a")).toEqual([
      { accountId: "user_a", userId: "user_a", role: "owner" },
    ]);
  });

  test("a user resolves ONLY their own memberships (login-path isolation via withUser)", async () => {
    await ensurePersonalAccount(tp.pg, "user_a");
    await ensurePersonalAccount(tp.pg, "user_b");
    expect(
      (await resolveUserAccounts(tp.pg, "user_a")).map((m) => m.accountId),
    ).toEqual(["user_a"]);
    expect(
      (await resolveUserAccounts(tp.pg, "user_b")).map((m) => m.accountId),
    ).toEqual(["user_b"]);
  });

  test("full getSession() resolution: personal account, selected, no manage surface touched", async () => {
    // Mirrors apps/site lib/auth.ts resolveActiveAccount end-to-end using ONLY the open surface.
    await ensurePersonalAccount(tp.pg, "user_a");
    const memberships = await resolveUserAccounts(tp.pg, "user_a");
    const active = selectActiveAccount(memberships);
    expect(active).toEqual({
      accountId: "user_a",
      userId: "user_a",
      role: "owner",
    });
  });
});

// What versions up to 0.4.6 created. A database made by them keeps this policy until it is migrated.
const EARLIER_POLICY_SQL = `
DROP POLICY account_member_isolation ON account_member;
DROP POLICY account_member_own_rows ON account_member;
CREATE POLICY account_member_isolation ON account_member
  USING (
    account_id = current_setting('${TENANT_GUC}', true)
    OR user_id = current_setting('${USER_GUC}', true)
  )
  WITH CHECK (account_id = current_setting('${TENANT_GUC}', true));`;

describe.each([
  ["a new database", ""],
  [
    "a migrated database",
    EARLIER_POLICY_SQL + ACCOUNT_MEMBER_POLICY_MIGRATION_SQL,
  ],
])("account_member policies in %s", (_name, setupSql) => {
  const allRows = async (): Promise<unknown[]> =>
    (
      await tp.pg.query(
        `SELECT account_id, user_id, role FROM account_member ORDER BY 1, 2`,
      )
    ).rows;

  beforeEach(async () => {
    await tp.exec(setupSql);
    await tp.exec(
      `INSERT INTO account_member (account_id, user_id, role) VALUES
         ('org_1', 'user_1', 'owner'), ('org_2', 'user_1', 'seat'),
         ('org_2', 'user_2', 'owner'), ('', 'user_3', 'owner'), ('org_3', '', 'seat');`,
    );
  });

  test("the login path reads its own rows and changes none", async () => {
    const before = await allRows();
    const ids = (await resolveUserAccounts(tp.pg, "user_1")).map(
      (m) => m.accountId,
    );
    expect(ids.sort()).toEqual(["org_1", "org_2"]);
    for (const sql of [
      `DELETE FROM account_member`,
      `UPDATE account_member SET role = 'owner'`,
    ]) {
      await withUser(tp.pg, "user_1", (tx) => tx.query(sql));
      expect(await allRows()).toEqual(before);
    }
    await expect(
      withUser(tp.pg, "user_1", (tx) =>
        tx.query(
          `INSERT INTO account_member (account_id, user_id, role) VALUES ('org_9', 'user_1', 'owner')`,
        ),
      ),
    ).rejects.toThrow();
  });

  test("the account path still lists, changes and removes its own members only", async () => {
    await withTenant(tp.pg, "org_2", async (tx) => {
      const { rows } = await tx.query(`SELECT user_id FROM account_member`);
      expect(rows).toHaveLength(2);
      await tx.query(`UPDATE account_member SET role = 'seat'`);
      await tx.query(`DELETE FROM account_member WHERE user_id = 'user_1'`);
    });
    expect(await allRows()).toEqual([
      { account_id: "", user_id: "user_3", role: "owner" },
      { account_id: "org_1", user_id: "user_1", role: "owner" },
      { account_id: "org_2", user_id: "user_2", role: "seat" },
      { account_id: "org_3", user_id: "", role: "seat" },
    ]);
  });

  test("settings that a pooler reset to the empty string match no row", async () => {
    const { rows } = await tp.pg.transaction(async (tx) => {
      await tx.query(
        `SELECT set_config($1, '', true), set_config($2, '', true)`,
        [TENANT_GUC, USER_GUC],
      );
      await tx.exec(`SET LOCAL ROLE app`);
      return tx.query(`SELECT * FROM account_member`);
    });
    expect(rows).toEqual([]);
  });
});

test("the migration closes the hole on a table with rows, keeps them, and can be taken back", async () => {
  const rows = async (): Promise<unknown[]> =>
    (await tp.pg.query(`SELECT * FROM account_member ORDER BY 1, 2`)).rows;
  /** How many memberships a signed-in user can delete on the login path; nothing is kept. */
  const deletable = async (): Promise<number> => {
    let count = -1;
    await withUser(tp.pg, "user_1", async (tx) => {
      const gone = await tx.query(
        `DELETE FROM account_member RETURNING account_id`,
      );
      count = gone.rows.length;
      throw new Error("undo");
    }).catch(() => undefined);
    return count;
  };
  await tp.exec(EARLIER_POLICY_SQL);
  await tp.exec(
    `INSERT INTO account_member (account_id, user_id, role) VALUES
       ('org_1', 'user_1', 'owner'), ('org_2', 'user_1', 'seat'), ('org_2', 'user_2', 'owner');`,
  );
  const before = await rows();
  expect(await deletable()).toBe(2);

  // Twice: a migration that runs again must not fail.
  for (let run = 0; run < 2; run += 1) {
    await tp.pg.transaction((tx) =>
      tx.exec(ACCOUNT_MEMBER_POLICY_MIGRATION_SQL),
    );
    expect(await rows()).toEqual(before);
    expect(await deletable()).toBe(0);
    expect(await resolveUserAccounts(tp.pg, "user_1")).toHaveLength(2);
  }

  // The way back: both policies go, the earlier one returns.
  await tp.pg.transaction((tx) => tx.exec(EARLIER_POLICY_SQL));
  expect(await rows()).toEqual(before);
  expect(await deletable()).toBe(2);
  expect(await resolveUserAccounts(tp.pg, "user_1")).toHaveLength(2);
});

describe("active-account selection (pure)", () => {
  const M = (
    accountId: string,
    userId: string,
    role: "owner" | "seat" = "owner",
  ): AccountMembership => ({ accountId, userId, role });

  test("selectActiveAccount: a valid requested account wins", () => {
    const ms = [M("user_a", "user_a"), M("org_1", "user_a", "seat")];
    expect(selectActiveAccount(ms, "org_1")?.accountId).toBe("org_1");
  });

  test("selectActiveAccount: defaults to the personal account", () => {
    const ms = [M("org_1", "user_a", "seat"), M("user_a", "user_a")];
    expect(selectActiveAccount(ms)?.accountId).toBe("user_a");
  });

  test("selectActiveAccount: falls back to the first membership", () => {
    const ms = [M("org_1", "user_a", "seat"), M("org_2", "user_a", "seat")];
    expect(selectActiveAccount(ms, "nope")?.accountId).toBe("org_1");
  });

  test("selectActiveAccount: null when the user has no memberships", () => {
    expect(selectActiveAccount([])).toBeNull();
  });
});
