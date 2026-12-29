// The rule: a debit either takes the credits or fails and leaves nothing behind. It never says "already
// done" for something another operation did.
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
  InsufficientCreditsError,
  ValidationError,
  asCredits,
} from "@caisson-sh/kernel";
import { type TenantExecutor, withTenant } from "@caisson-sh/tenancy-rls";
import {
  CREDIT_EXPIRY_MIGRATION_SQL,
  CREDIT_ROUNDING_MIGRATION_SQL,
  CREDIT_SCHEMA_SQL,
  GRANT_CONSUMPTION_MIGRATION_SQL,
  balance,
  debit,
  getLedger,
  grant,
} from "./index.ts";

let tp: TestPg;
const A = "acct_a";

beforeEach(async () => {
  if (!tp) tp = await newTestPg();
  await tp.exec(
    `DROP TABLE IF EXISTS grant_consumption; DROP TABLE IF EXISTS credit_expiry_notice; DROP TABLE IF EXISTS credit_event; DROP TABLE IF EXISTS credit_wallet;`,
  );
  await tp.exec(CREDIT_SCHEMA_SQL);
  await tp.exec(CREDIT_ROUNDING_MIGRATION_SQL);
  await tp.exec(CREDIT_EXPIRY_MIGRATION_SQL);
  await tp.exec(GRANT_CONSUMPTION_MIGRATION_SQL);
});

afterAll(async () => {
  await tp.close();
});

const topUp = (tx: TenantExecutor, amount: number, idempotencyKey: string) =>
  grant(tx, {
    accountId: A,
    amount: asCredits(amount),
    eventType: "topup",
    idempotencyKey,
  });
const spend = (tx: TenantExecutor, amount: number, idempotencyKey: string) =>
  debit(tx, {
    accountId: A,
    amount: asCredits(amount),
    eventType: "ai_feature_debit",
    idempotencyKey,
  });

describe("a refused debit", () => {
  test("caught inside the transaction, it leaves no history and is not free next time", async () => {
    const attempt = () =>
      withTenant(tp.pg, A, async (tx) => {
        try {
          return (await spend(tx, 50, "job-1")).idempotent;
        } catch (error) {
          if (error instanceof InsufficientCreditsError) return "refused";
          throw error;
        }
      });
    await withTenant(tp.pg, A, (tx) => topUp(tx, 10, "order-1"));
    expect(await attempt()).toBe("refused");
    expect(await attempt()).toBe("refused");
    const ledger = await withTenant(tp.pg, A, (tx) => getLedger(tx, A));
    expect(ledger.map((e) => e.amount)).toEqual([10]);

    await withTenant(tp.pg, A, (tx) => topUp(tx, 45, "order-2"));
    expect(await attempt()).toBe(false);
    // 5 left. The repeat of the debit that went through is a repeat, not a refusal.
    expect(await attempt()).toBe(true);
    expect(await withTenant(tp.pg, A, (tx) => balance(tx, A))).toBe(5);
  });
});

describe("the refusal says why", () => {
  test("it names what can be spent, also after a refund that older versions left unattributed", async () => {
    await withTenant(tp.pg, A, (tx) => topUp(tx, 30, "order-1"));
    // Such a refund lowered the wallet and left the grant as it was.
    await tp.exec(`UPDATE credit_wallet SET balance = 10`);
    const refusal = await withTenant(tp.pg, A, (tx) =>
      spend(tx, 50, "job-1"),
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(InsufficientCreditsError);
    expect((refusal as InsufficientCreditsError).details).toMatchObject({
      required: 50,
      balance: 10,
    });
  });

  test("a key of another kind is refused as such, also when the balance is short", async () => {
    await withTenant(tp.pg, A, (tx) => topUp(tx, 10, "order-1"));
    await expect(
      withTenant(tp.pg, A, (tx) => spend(tx, 50, "order-1")),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("one key, one operation", () => {
  test("a debit under the key of a grant is refused, not free", async () => {
    await withTenant(tp.pg, A, (tx) => topUp(tx, 100, "order-1"));
    await expect(
      withTenant(tp.pg, A, (tx) => spend(tx, 40, "order-1")),
    ).rejects.toThrow("idempotencyKey is already used by a topup");
    await withTenant(tp.pg, A, (tx) => spend(tx, 40, "job-1"));
    await expect(
      withTenant(tp.pg, A, (tx) => topUp(tx, 40, "job-1")),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await withTenant(tp.pg, A, (tx) => balance(tx, A))).toBe(60);
  });

  test("a repeat of the same operation is still a repeat", async () => {
    for (const idempotent of [false, true]) {
      expect(
        await withTenant(tp.pg, A, async (tx) => [
          (await topUp(tx, 100, "order-1")).idempotent,
          (await spend(tx, 40, "job-1")).idempotent,
        ]),
      ).toEqual([idempotent, idempotent]);
    }
  });
});
