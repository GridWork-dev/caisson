// The rule: a call costs what it used, no more. The part of the hold that comes back is worth exactly
// what it was worth before the call: same credits, same expiry, spent in the same order. Repeating a
// reserve or a reconcile changes nothing.
import {
  afterAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
// PGlite under CI runner load regularly crosses the 5s default; repo-wide standard treatment.
setDefaultTimeout(60_000);
import { newTestPg, type TestPg } from "@caisson-sh/testing";
import {
  CREDIT_EXPIRY_MIGRATION_SQL,
  CREDIT_ROUNDING_MIGRATION_SQL,
  CREDIT_SCHEMA_SQL,
  GRANT_CONSUMPTION_MIGRATION_SQL,
  balance,
  grant,
  spendableBalance,
  sweepExpiredGrants,
} from "@caisson-sh/credits";
import {
  ConflictError,
  InsufficientCreditsError,
  asCredits,
  asMicroUsdPerCredit,
} from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";
import {
  AI_METER_SCHEMA_SQL,
  SPEND_BREAKER_TABLE,
  SPEND_POLICY_TABLE,
  TENANT_SPEND_WINDOW_TABLE,
  USAGE_EVENT_TABLE,
  reconcile,
  reserve,
  type MeterConfig,
} from "./index.ts";

let tp: TestPg;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(async () => {
  if (!tp) tp = await newTestPg();
  await tp.exec(
    [
      USAGE_EVENT_TABLE,
      TENANT_SPEND_WINDOW_TABLE,
      SPEND_POLICY_TABLE,
      SPEND_BREAKER_TABLE,
      "grant_consumption",
      "credit_expiry_notice",
      "credit_event",
      "credit_wallet",
    ]
      .map((t) => `DROP TABLE IF EXISTS ${t} CASCADE;`)
      .join("\n"),
  );
  await tp.exec(CREDIT_SCHEMA_SQL);
  await tp.exec(CREDIT_ROUNDING_MIGRATION_SQL);
  await tp.exec(CREDIT_EXPIRY_MIGRATION_SQL);
  await tp.exec(GRANT_CONSUMPTION_MIGRATION_SQL);
  await tp.exec(AI_METER_SCHEMA_SQL);
});

afterAll(async () => {
  await tp.close();
});

/** Input is free and one output token costs one credit, so a call's price is its output length. */
const call = {
  provider: "test",
  model: "model",
  lane: "default",
  config: {
    priceBook: {
      "test/model": {
        inputPerMTok: 0,
        cachedInputPerMTok: 0,
        outputPerMTok: 1_000_000,
      },
    },
    conversion: { microUsdPerCredit: asMicroUsdPerCredit(1) },
    now: new Date("2026-06-27T12:00:00Z"),
  } satisfies MeterConfig,
};

/** Purchases are a millisecond apart, in the order they are made. PGlite's clock has no finer steps, and
 * two purchases within one step are spent by expiry, not by order. */
let purchases = 0;
const buy = async (
  accountId: string,
  amount: number,
  id: string,
  days: number,
) => {
  await withTenant(tp.pg, accountId, (tx) =>
    grant(tx, {
      accountId,
      amount: asCredits(amount),
      eventType: "purchase",
      sourceEventId: id,
      expiresAt: new Date(Date.now() + days * DAY),
    }),
  );
  purchases += 1;
  await tp.query(
    `UPDATE credit_event SET created_at = $3 WHERE account_id = $1 AND source_event_id = $2`,
    [accountId, id, new Date(Date.UTC(2026, 0, 1) + purchases).toISOString()],
  );
};
const hold = (accountId: string, callId: string, amount: number) =>
  withTenant(tp.pg, accountId, (tx) =>
    reserve(tx, {
      ...call,
      accountId,
      callId,
      messages: [],
      maxOutputTokens: amount,
    }),
  );
const settle = (
  accountId: string,
  callId: string,
  reservedCredits: number,
  used: number,
) =>
  withTenant(tp.pg, accountId, (tx) =>
    reconcile(tx, {
      ...call,
      accountId,
      callId,
      reservedCredits,
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: used },
    }),
  );
const sweep = (accountId: string) =>
  withTenant(tp.pg, accountId, (tx) => sweepExpiredGrants(tx, accountId));
const wallet = (accountId: string) =>
  withTenant(tp.pg, accountId, async (tx) => ({
    balance: await balance(tx, accountId),
    spendable: await spendableBalance(tx, accountId),
  }));
const passDays = (accountId: string, days: number) =>
  tp.query(
    `UPDATE credit_event SET expires_at = expires_at - make_interval(days => $2::int) WHERE account_id = $1`,
    [accountId, days],
  );

test("a refunded hold does not live longer than the purchase it came from", async () => {
  const A = "acct_a";
  await buy(A, 1_000, "pi_1", 10);
  await hold(A, "call_1", 900);
  expect(await settle(A, "call_1", 900, 1)).toMatchObject({
    refundedCredits: 899,
    balance: 999,
  });
  await passDays(A, 11);
  expect(await wallet(A)).toEqual({ balance: 999, spendable: 0 });
  await sweep(A);
  expect(await wallet(A)).toEqual({ balance: 0, spendable: 0 });
});

test("a repeated reserve with a larger estimate holds, and reports, what the first one took", async () => {
  const A = "acct_a";
  await buy(A, 100, "pi_1", 10);
  expect((await hold(A, "call_1", 5)).reservedCredits).toBe(5);
  const again = await hold(A, "call_1", 40);
  expect(again).toMatchObject({
    idempotent: true,
    reservedCredits: 5,
    balance: 95,
  });
  // The call used 2: 3 of the 5 come back.
  expect(await settle(A, "call_1", again.reservedCredits, 2)).toMatchObject({
    deltaCredits: -3,
    refundedCredits: 3,
    balance: 98,
    spent: 2,
  });
});

test("a call that costs more than the wallet holds is not free when both legs share a transaction", async () => {
  const A = "acct_a";
  const usageRows = () =>
    tp.query<{ credits: number; cost_micro_usd: number }>(
      `SELECT credits, cost_micro_usd FROM ${USAGE_EVENT_TABLE} ORDER BY created_at`,
    );
  const whole = (callId: string, held: number, used: number) =>
    withTenant(tp.pg, A, async (tx) => {
      const { reservedCredits, windowKey } = await reserve(tx, {
        ...call,
        accountId: A,
        callId,
        messages: [],
        maxOutputTokens: held,
      });
      // The provider answers here and has to be paid.
      return reconcile(tx, {
        ...call,
        accountId: A,
        callId,
        reservedCredits,
        windowKey,
        usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: used },
      });
    });

  await buy(A, 10, "pi_1", 10);
  expect(await whole("covered", 1, 3)).toMatchObject({
    chargedCredits: 2,
    unpaidCredits: 0,
    balance: 7,
  });
  // Costs 20, the wallet has 7: it pays the 7, and the real cost is on record.
  expect(await whole("too_much", 1, 20)).toMatchObject({
    actualCredits: 20,
    chargedCredits: 6,
    unpaidCredits: 13,
    balance: 0,
    spent: 23,
  });
  await expect(whole("again", 1, 20)).rejects.toBeInstanceOf(
    InsufficientCreditsError,
  );
  expect(await usageRows()).toEqual([
    { credits: 3, cost_micro_usd: 3 },
    { credits: 7, cost_micro_usd: 20 },
  ]);

  // In two transactions the hold is safe already. The error stays, and a top-up settles the call.
  await buy(A, 1, "pi_2", 10);
  await hold(A, "split", 1);
  await expect(settle(A, "split", 1, 5)).rejects.toBeInstanceOf(
    InsufficientCreditsError,
  );
  expect(await wallet(A)).toEqual({ balance: 0, spendable: 0 });
  await buy(A, 10, "pi_3", 10);
  expect(await settle(A, "split", 1, 5)).toMatchObject({
    chargedCredits: 4,
    unpaidCredits: 0,
    balance: 6,
  });
});

test("reserve says when a call id is used up, so the provider is not called for free", async () => {
  const A = "acct_a";
  await buy(A, 200, "pi_1", 10);
  expect((await hold(A, "ok", 5)).settled).toBe(false);
  // Repeated before it was settled, for example after a crash: the hold still pays for the call.
  expect(await hold(A, "ok", 5)).toMatchObject({
    idempotent: true,
    settled: false,
  });
  await settle(A, "ok", 5, 2);
  expect((await hold(A, "ok", 5)).settled).toBe(true);
  // A failed call settles at zero: the hold went back, so a repeat could never be charged.
  await hold(A, "failed", 5);
  await settle(A, "failed", 5, 0);
  const before = await wallet(A);
  await expect(hold(A, "failed", 5)).rejects.toBeInstanceOf(ConflictError);
  expect(await wallet(A)).toEqual(before);
  // Without a hold (the customer's own key) it is the only sign of a repeat.
  const ownKey = { ...call, accountId: A, callId: "own" };
  const reserveOwn = () =>
    withTenant(tp.pg, A, (tx) =>
      reserve(tx, {
        ...ownKey,
        keySource: "tenant",
        messages: [],
        maxOutputTokens: 5,
      }),
    );
  expect((await reserveOwn()).settled).toBe(false);
  await withTenant(tp.pg, A, (tx) =>
    reconcile(tx, {
      ...ownKey,
      keySource: "tenant",
      reservedCredits: 5,
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 2 },
    }),
  );
  expect((await reserveOwn()).settled).toBe(true);
});

test("reconcile goes by the hold in the ledger, not by the number it is given", async () => {
  const A = "acct_a";
  await buy(A, 200, "pi_1", 10);
  await hold(A, "call_1", 5);
  expect(await settle(A, "call_1", 80, 0)).toMatchObject({
    refundedCredits: 5,
    balance: 200,
    spent: 0,
  });
  // Nothing was held for this one, so all of its cost is charged.
  expect(await settle(A, "call_2", 80, 30)).toMatchObject({
    chargedCredits: 30,
    balance: 170,
  });
});

// ── Random sequences against a plain model ──

/** Deterministic random numbers (mulberry32), so a failing sequence can be run again. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

test("a settled call id never takes a hold, also when the first call held nothing", async () => {
  const A = "acct_a";
  await buy(A, 100, "pi_1", 10);
  const spent = () =>
    tp.query<{ spent: number }>(
      `SELECT spent FROM ${TENANT_SPEND_WINDOW_TABLE} WHERE account_id = $1`,
      [A],
    );
  // The estimate was 0 and the call cost 3: no hold, one charge.
  await hold(A, "no_hold", 0);
  await settle(A, "no_hold", 0, 3);
  expect(await hold(A, "no_hold", 50)).toMatchObject({
    settled: true,
    reservedCredits: 0,
    balance: 97,
    spent: 3,
  });
  // On the customer's own key first, then on the platform's.
  await withTenant(tp.pg, A, (tx) =>
    reconcile(tx, {
      ...call,
      accountId: A,
      callId: "own_key",
      keySource: "tenant",
      reservedCredits: 0,
      usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 2 },
    }),
  );
  expect((await hold(A, "own_key", 50)).settled).toBe(true);
  // Settled at nothing: a repeat could not be charged.
  await hold(A, "nothing", 0);
  await settle(A, "nothing", 0, 0);
  await expect(hold(A, "nothing", 50)).rejects.toBeInstanceOf(ConflictError);
  expect(await wallet(A)).toEqual({ balance: 97, spendable: 97 });
  expect(await spent()).toEqual([{ spent: 5 }]);
});

interface Lot {
  left: number;
  expiresOnDay: number;
}
interface OpenCall {
  id: string;
  held: number;
  taken: { lot: Lot; amount: number }[];
}

test("random purchases, calls, retries and expiries match the model", async () => {
  let refunds = 0;
  for (let seed = 1; seed <= 20; seed += 1) {
    const acct = `acct_${seed}`;
    const next = seeded(seed);
    const lots: Lot[] = [];
    const open: OpenCall[] = [];
    const settled: { id: string; held: number; used: number }[] = [];
    // No limits, only the count. One credit is one micro-USD here, so both units must agree.
    await tp.query(
      `INSERT INTO spend_policy (account_id, scope, unit, window_granularity) VALUES ($1, 'account', 'micro_usd', 'month')`,
      [acct],
    );
    let day = 0;
    let bought = 0;
    let used = 0;
    let expired = 0;

    const total = (some: Lot[]) => some.reduce((sum, l) => sum + l.left, 0);
    const live = () => lots.filter((l) => l.expiresOnDay > day);
    /** Take from the live lots, oldest first; null when they do not hold enough. */
    const take = (amount: number): OpenCall["taken"] | null => {
      if (total(live()) < amount) return null;
      const taken: OpenCall["taken"] = [];
      let rest = amount;
      for (const lot of live()) {
        const part = Math.min(lot.left, rest);
        if (part === 0) continue;
        lot.left -= part;
        rest -= part;
        taken.push({ lot, amount: part });
      }
      return taken;
    };

    for (let step = 0; step < 50; step += 1) {
      const id = `s${seed}_${step}`;
      const kind = next(10);
      if (kind < 2 || lots.length === 0) {
        const amount = 50 + next(200);
        const days = 1 + next(40);
        await buy(acct, amount, id, days);
        lots.push({ left: amount, expiresOnDay: day + days });
        bought += amount;
      } else if (kind < 5) {
        const amount = 1 + next(150);
        const taken = take(amount);
        if (taken === null) {
          await expect(hold(acct, id, amount)).rejects.toBeInstanceOf(
            InsufficientCreditsError,
          );
        } else {
          expect((await hold(acct, id, amount)).reservedCredits).toBe(amount);
          open.push({ id, held: amount, taken });
        }
      } else if (kind < 8 && open.length > 0) {
        const at = next(open.length);
        const one = open[at]!;
        // Mostly far below the hold, sometimes above it.
        const cost = next(5) === 0 ? one.held + next(20) : next(one.held + 1);
        const extra = Math.max(0, cost - one.held);
        if (extra > 0 && take(extra) === null) {
          await expect(
            settle(acct, one.id, one.held, cost),
          ).rejects.toBeInstanceOf(InsufficientCreditsError);
        } else {
          // Give back what was not used, last taken first.
          let back = Math.max(0, one.held - cost);
          if (back > 0) refunds += 1;
          for (const part of [...one.taken].reverse()) {
            const amount = Math.min(part.amount, back);
            part.lot.left += amount;
            back -= amount;
          }
          const result = await settle(acct, one.id, one.held, cost);
          expect(result.idempotent).toBe(false);
          open.splice(at, 1);
          settled.push({ id: one.id, held: one.held, used: cost });
          used += cost;
        }
      } else if (kind === 8) {
        const days = 1 + next(12);
        await passDays(acct, days);
        day += days;
        if (next(2) === 0) {
          const gone = lots.filter((l) => l.expiresOnDay <= day);
          expect((await sweep(acct)).creditsExpired).toBe(total(gone));
          expired += total(gone);
          for (const lot of gone) lot.left = 0;
        }
      } else {
        // A retry of a hold, and one of a settlement.
        const one = open[next(open.length || 1)];
        if (one) {
          // The repeat may come with another estimate. The hold stays what it was.
          const again = await hold(acct, one.id, one.held + next(50));
          expect(again.idempotent).toBe(true);
          expect(again.reservedCredits).toBe(one.held);
        }
        const old = settled[next(settled.length || 1)];
        if (old) {
          const again = await settle(acct, old.id, old.held, old.used);
          expect(again.idempotent).toBe(true);
        }
      }
      expect(await wallet(acct)).toEqual({
        balance: total(lots),
        spendable: total(live()),
      });
    }
    // Used, expired, still held by an open call, or still in the wallet: nothing else, nothing missing.
    const held = open.reduce((sum, one) => sum + one.held, 0);
    expect(bought).toBe(used + expired + held + total(lots));
    const windows = await tp.query<{ unit: string; spent: number }>(
      `SELECT unit, spent FROM tenant_spend_window WHERE account_id = $1 ORDER BY unit`,
      [acct],
    );
    expect(windows).toEqual([
      { unit: "credits", spent: used + held },
      { unit: "micro_usd", spent: used + held },
    ]);
  }
  expect(refunds).toBeGreaterThan(50);
});
