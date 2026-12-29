// The rule: credits a debit gives back are the same credits. They return to the grants they came from,
// with the same expiry and the same place in the burn order, and never more of them than were taken.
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
import { asCredits } from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";
import {
  CREDIT_EXPIRY_MIGRATION_SQL,
  CREDIT_ROUNDING_MIGRATION_SQL,
  CREDIT_SCHEMA_SQL,
  GRANT_CONSUMPTION_MIGRATION_SQL,
  balance,
  clawback,
  debit,
  expiringSoon,
  getLedger,
  grant,
  readDebit,
  returnDebit,
  spendableBalance,
  sweepExpiredGrants,
} from "./index.ts";

let tp: TestPg;
const A = "acct_a";
const DAY = 24 * 60 * 60 * 1000;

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

const inA = <T>(fn: Parameters<typeof withTenant<T>>[2]): Promise<T> =>
  withTenant(tp.pg, A, fn);

const buy = (amount: number, sourceEventId: string, days: number) =>
  inA((tx) =>
    grant(tx, {
      accountId: A,
      amount: asCredits(amount),
      eventType: "purchase",
      sourceEventId,
      expiresAt: new Date(Date.now() + days * DAY),
    }),
  );
const hold = (amount: number, idempotencyKey: string) =>
  inA((tx) =>
    debit(tx, {
      accountId: A,
      amount: asCredits(amount),
      eventType: "feature_debit",
      feature: "inference_call",
      idempotencyKey,
    }),
  );
const giveBack = (amount: number, debitKey: string, idempotencyKey: string) =>
  inA((tx) =>
    returnDebit(tx, {
      accountId: A,
      debitKey,
      amount: asCredits(amount),
      idempotencyKey,
    }),
  );
const soon = async () => (await inA((tx) => expiringSoon(tx, A, 30))).credits;
const spendable = () => inA((tx) => spendableBalance(tx, A));

describe("returnDebit", () => {
  test("the credits keep their expiry, and the next debit takes them first again", async () => {
    await buy(100, "soon", 5);
    await buy(100, "late", 300);
    await hold(150, "call_1");
    expect(await giveBack(140, "call_1", "call_1:back")).toEqual({
      balance: 190,
      idempotent: false,
      returned: 140,
    });
    // As if the debit had been 10 from the start: 90 left of the older grant, 100 of the newer one.
    expect(await soon()).toBe(90);
    await hold(90, "call_2");
    expect(await soon()).toBe(0);
    expect(await spendable()).toBe(100);
    const ledger = await inA((tx) => getLedger(tx, A));
    expect(ledger.map((e) => [e.event_type, e.amount])).toEqual([
      ["purchase", 100],
      ["purchase", 100],
      ["feature_debit", -150],
      ["feature_grant", 140],
      ["feature_debit", -90],
    ]);
  });

  test("never more than the debit took, and nothing for a repeat or an unknown debit", async () => {
    await buy(100, "p", 300);
    await hold(40, "call_1");
    expect((await giveBack(30, "call_1", "back_1")).returned).toBe(30);
    expect(await giveBack(30, "call_1", "back_1")).toMatchObject({
      returned: 0,
      idempotent: true,
    });
    // The rest in one call, then the same call again: nothing is left on the debit, and it is a repeat.
    expect(await giveBack(999, "call_1", "back_2")).toMatchObject({
      returned: 10,
      idempotent: false,
    });
    expect(await giveBack(999, "call_1", "back_2")).toEqual({
      balance: 100,
      returned: 0,
      idempotent: true,
    });
    expect((await giveBack(999, "call_1", "back_3")).returned).toBe(0);
    expect((await giveBack(5, "no such call", "back_4")).returned).toBe(0);
    expect(await inA((tx) => balance(tx, A))).toBe(100);
    expect(await spendable()).toBe(100);
  });

  test("readDebit tells what a debit took, and nothing for a grant or an unknown key", async () => {
    await buy(100, "p", 300);
    await hold(40, "call_1");
    await giveBack(30, "call_1", "back_1");
    const read = (key: string) => inA((tx) => readDebit(tx, A, key));
    expect(await read("call_1")).toMatchObject({
      amount: 40,
      roundingRaw: null,
    });
    expect((await read("call_1"))?.at).toBeInstanceOf(Date);
    expect(await read("back_1")).toBeNull();
    expect(await read("no such call")).toBeNull();
  });

  test("credits whose grant expired and was swept meanwhile leave with the next sweep", async () => {
    await buy(100, "p", 5);
    await hold(60, "call_1");
    await tp.exec(
      `UPDATE credit_event SET expires_at = now() - interval '1 hour' WHERE amount > 0`,
    );
    const sweep = () => inA((tx) => sweepExpiredGrants(tx, A));
    expect((await sweep()).creditsExpired).toBe(40);
    await giveBack(50, "call_1", "back_1");
    expect(await spendable()).toBe(0);
    expect((await sweep()).creditsExpired).toBe(50);
    expect(await inA((tx) => balance(tx, A))).toBe(0);
    expect((await sweep()).creditsExpired).toBe(0);
  });

  test("a refund of the purchase finds the credits where they belong", async () => {
    await buy(100, "pi_1", 5);
    await buy(100, "pi_2", 300);
    await hold(80, "call_1");
    await giveBack(70, "call_1", "back_1");
    await inA((tx) =>
      clawback(tx, { accountId: A, amount: 100, sourceEventId: "pi_1" }),
    );
    // 90 from the refunded purchase and the used 10 from the other one, none from the ledger entry
    // that recorded the return.
    expect(await soon()).toBe(0);
    expect((await inA((tx) => expiringSoon(tx, A, 365))).credits).toBe(90);
    expect(await spendable()).toBe(90);
  });
});
