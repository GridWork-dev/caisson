// The rule: every credit granted is spent, refunded, expired or still spendable, and exactly one of
// these. A refund or an expiry of one purchase never removes credits another purchase still holds
// beyond what that refund asks for, and an operation repeated under the same id changes nothing.
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
// PGlite under CI runner load regularly crosses the 5s default; repo-wide standard treatment.
setDefaultTimeout(60_000);
import { newTestPg, type TestPg } from "@caisson-sh/testing";
import { InsufficientCreditsError, asCredits } from "@caisson-sh/kernel";
import { withTenant } from "@caisson-sh/tenancy-rls";
import {
  CREDIT_EXPIRY_MIGRATION_SQL,
  CREDIT_LINE_ITEM_MIGRATION_SQL,
  CREDIT_ROUNDING_MIGRATION_SQL,
  CREDIT_SCHEMA_SQL,
  CREDIT_ZERO_CLAWBACK_MIGRATION_SQL,
  CREDIT_ZERO_CLAWBACK_ROLLBACK_SQL,
  GRANT_CONSUMPTION_MIGRATION_SQL,
  balance,
  clawback,
  debit,
  expiringSoon,
  getLedger,
  grant,
  spendableBalance,
  sweepExpiredGrants,
} from "./index.ts";

let tp: TestPg;
const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number): Date => new Date(Date.now() + n * DAY);

beforeEach(async () => {
  if (!tp) tp = await newTestPg();
  await tp.exec(
    `DROP TABLE IF EXISTS grant_consumption; DROP TABLE IF EXISTS credit_expiry_notice; DROP TABLE IF EXISTS credit_event; DROP TABLE IF EXISTS credit_wallet;`,
  );
  await tp.exec(CREDIT_SCHEMA_SQL);
  await tp.exec(CREDIT_ROUNDING_MIGRATION_SQL);
  await tp.exec(CREDIT_LINE_ITEM_MIGRATION_SQL);
  await tp.exec(CREDIT_EXPIRY_MIGRATION_SQL);
  await tp.exec(GRANT_CONSUMPTION_MIGRATION_SQL);
  await tp.exec(CREDIT_ZERO_CLAWBACK_MIGRATION_SQL);
});

afterAll(async () => {
  await tp.close();
});

const as = <T>(
  accountId: string,
  fn: Parameters<typeof withTenant<T>>[2],
): Promise<T> => withTenant(tp.pg, accountId, fn);

/** Purchases are a millisecond apart, in the order they are made. PGlite's clock has no finer steps, and
 * two purchases within one step are spent by expiry, not by order. */
let purchases = 0;
const buy = async (
  accountId: string,
  amount: number,
  sourceEventId: string,
  expiresAt: Date,
  lineItemId?: string,
) => {
  const result = await as(accountId, (tx) =>
    grant(tx, {
      accountId,
      amount: asCredits(amount),
      eventType: "purchase",
      sourceEventId,
      expiresAt,
      ...(lineItemId === undefined ? {} : { lineItemId }),
    }),
  );
  if (!result.idempotent) {
    purchases += 1;
    await tp.query(
      `UPDATE credit_event SET created_at = $4
       WHERE account_id = $1 AND source_event_id = $2 AND event_type = 'purchase'
         AND line_item_id IS NOT DISTINCT FROM $3`,
      [
        accountId,
        sourceEventId,
        lineItemId ?? null,
        new Date(Date.UTC(2026, 0, 1) + purchases).toISOString(),
      ],
    );
  }
  return result;
};

/** Let `days` pass for one account: every expiry moves closer, nothing else changes. */
const passDays = (accountId: string, days: number) =>
  tp.query(
    `UPDATE credit_event SET expires_at = expires_at - make_interval(days => $2::int) WHERE account_id = $1`,
    [accountId, days],
  );

const wallet = (accountId: string) =>
  as(accountId, async (tx) => ({
    balance: await balance(tx, accountId),
    spendable: await spendableBalance(tx, accountId),
  }));

describe("a refunded grant that expires", () => {
  const A = "acct_a";

  test("a full refund, then expiry, leaves a later purchase whole", async () => {
    await buy(A, 100, "pi_1", inDays(-1));
    await as(A, (tx) =>
      clawback(tx, { accountId: A, amount: 100, sourceEventId: "pi_1" }),
    );
    await as(A, (tx) => sweepExpiredGrants(tx, A));
    await buy(A, 100, "pi_2", inDays(365));
    expect(await as(A, (tx) => sweepExpiredGrants(tx, A))).toEqual({
      grantsExpired: 0,
      creditsExpired: 0,
    });
    expect(await wallet(A)).toEqual({ balance: 100, spendable: 100 });
  });

  test("a partial refund, then expiry, burns only what the refund left", async () => {
    await buy(A, 100, "pi_1", inDays(-1));
    await as(A, (tx) =>
      clawback(tx, { accountId: A, amount: 60, sourceEventId: "pi_1" }),
    );
    await buy(A, 100, "pi_2", inDays(365));
    expect(await as(A, (tx) => sweepExpiredGrants(tx, A))).toEqual({
      grantsExpired: 1,
      creditsExpired: 40,
    });
    expect(await wallet(A)).toEqual({ balance: 100, spendable: 100 });
  });

  test("a line refund takes from that line's grant, not from the oldest one", async () => {
    await buy(A, 50, "txn_1", inDays(5), "line_a");
    await buy(A, 50, "txn_1", inDays(300), "line_b");
    await as(A, (tx) =>
      clawback(tx, {
        accountId: A,
        amount: 50,
        sourceEventId: "adj_1:line_b",
        lineItemId: "line_b",
      }),
    );
    expect((await as(A, (tx) => expiringSoon(tx, A, 30))).credits).toBe(50);
    expect((await as(A, (tx) => expiringSoon(tx, A, 365))).credits).toBe(50);
  });

  test("a refund written before clawbacks were attributed cannot burn live credits either", async () => {
    await buy(A, 100, "pi_1", inDays(-1));
    await as(A, (tx) =>
      clawback(tx, { accountId: A, amount: 100, sourceEventId: "pi_1" }),
    );
    // What the older version left behind: the ledger row and the wallet change, no attribution.
    await tp.exec(`DELETE FROM grant_consumption`);
    await buy(A, 100, "pi_2", inDays(365));
    await as(A, (tx) => sweepExpiredGrants(tx, A));
    expect(await wallet(A)).toEqual({ balance: 100, spendable: 100 });
    // The remaining grant still expires in full when its own time comes.
    await passDays(A, 400);
    await as(A, (tx) => sweepExpiredGrants(tx, A));
    expect(await wallet(A)).toEqual({ balance: 0, spendable: 0 });
  });
});

describe("a refund that finds nothing left", () => {
  const A = "acct_a";
  const refund = () =>
    as(A, (tx) =>
      clawback(tx, { accountId: A, amount: 100, sourceEventId: "pi_1" }),
    );

  test("the same refund sent again does not take credits bought later", async () => {
    await buy(A, 100, "pi_1", inDays(365));
    await as(A, (tx) =>
      debit(tx, {
        accountId: A,
        amount: asCredits(100),
        eventType: "codegen_debit",
        idempotencyKey: "spend_1",
      }),
    );
    expect(await refund()).toEqual({
      balance: 0,
      clawedBack: 0,
      idempotent: false,
    });
    await buy(A, 100, "pi_2", inDays(365));
    expect(await refund()).toEqual({
      balance: 100,
      clawedBack: 0,
      idempotent: true,
    });
    expect(await wallet(A)).toEqual({ balance: 100, spendable: 100 });
  });

  test("only a refund may be recorded with amount 0", async () => {
    await expect(
      tp.query(
        `INSERT INTO credit_event (id, account_id, event_type, amount, idempotency_key) VALUES ('x', $1, 'topup', 0, 'zero')`,
        [A],
      ),
    ).rejects.toThrow("credit_event_amount_nonzero");
  });

  test("the way back works for a table owner whom row-level security binds too", async () => {
    await buy(A, 100, "pi_1", inDays(365));
    await withTenant(tp.pg, A, (tx) =>
      clawback(tx, { accountId: A, amount: 100, sourceEventId: "pi_1" }),
    );
    await withTenant(tp.pg, A, (tx) =>
      clawback(tx, { accountId: A, amount: 50, sourceEventId: "pi_other" }),
    );
    await tp.exec(
      `CREATE ROLE ledger_owner NOLOGIN NOSUPERUSER NOBYPASSRLS;
       ALTER TABLE credit_event OWNER TO ledger_owner;
       SET ROLE ledger_owner;`,
    );
    try {
      await tp.exec(CREDIT_ZERO_CLAWBACK_ROLLBACK_SQL);
    } finally {
      await tp.exec(`RESET ROLE`);
    }
    expect(
      await tp.query(`SELECT amount FROM credit_event ORDER BY amount`),
    ).toEqual([{ amount: -100 }, { amount: 100 }]);
    expect(
      await tp.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'credit_event'`,
      ),
    ).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    await expect(
      withTenant(tp.pg, A, (tx) =>
        clawback(tx, { accountId: A, amount: 50, sourceEventId: "pi_other" }),
      ),
    ).rejects.toThrow("credit_event_amount_nonzero");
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

interface Lot {
  source: string;
  bought: number;
  left: number;
  expiresOnDay: number;
}

/** The wallet as a list of purchases, oldest first. No database, no shared code. */
class Model {
  lots: Lot[] = [];
  day = 0;
  spent = 0;
  refunded = 0;
  expired = 0;

  live = (lot: Lot): boolean => lot.expiresOnDay > this.day;
  held = (lots: Lot[]): number => lots.reduce((sum, l) => sum + l.left, 0);

  take(lots: Lot[], amount: number): number {
    let open = amount;
    for (const lot of lots) {
      const taken = Math.min(lot.left, open);
      lot.left -= taken;
      open -= taken;
    }
    return amount - open;
  }
  spend(amount: number): boolean {
    const live = this.lots.filter(this.live);
    if (this.held(live) < amount) return false;
    this.spent += this.take(live, amount);
    return true;
  }
  refund(source: string, amount: number): number {
    const own = this.lots.filter((l) => l.source === source);
    const others = this.lots.filter((l) => l.source !== source);
    const taken = this.take(
      [
        ...own,
        ...others.filter(this.live),
        ...others.filter((l) => !this.live(l)),
      ],
      amount,
    );
    this.refunded += taken;
    return taken;
  }
  sweep(): number {
    const gone = this.lots.filter((l) => !this.live(l));
    const taken = this.take(gone, this.held(gone));
    this.expired += taken;
    return taken;
  }
}

async function runSequence(seed: number, steps: number): Promise<string[]> {
  const acct = `acct_${seed}`;
  const next = seeded(seed);
  const model = new Model();
  const log: string[] = [];
  /** Operations that already took effect: repeating one must be a no-op. */
  const done: (() => Promise<{ idempotent: boolean }>)[] = [];

  for (let step = 0; step < steps; step += 1) {
    const id = `s${seed}_${step}`;
    const kind = next(10);
    if (kind < 3 || model.lots.length === 0) {
      const amount = 1 + next(100);
      const days = 1 + next(40);
      const run = () => buy(acct, amount, id, inDays(days));
      log.push(`buy ${amount} for ${days}d`);
      expect((await run()).idempotent).toBe(false);
      model.lots.push({
        source: id,
        bought: amount,
        left: amount,
        expiresOnDay: model.day + days,
      });
      done.push(run);
    } else if (kind < 6) {
      const amount = 1 + next(80);
      const run = () =>
        as(acct, (tx) =>
          debit(tx, {
            accountId: acct,
            amount: asCredits(amount),
            eventType: "codegen_debit",
            idempotencyKey: id,
          }),
        );
      const paid = model.spend(amount);
      log.push(`spend ${amount} ${paid ? "ok" : "refused"}`);
      if (paid) {
        expect((await run()).idempotent).toBe(false);
        done.push(run);
      } else {
        await expect(run()).rejects.toBeInstanceOf(InsufficientCreditsError);
      }
    } else if (kind === 6) {
      const lot = model.lots[next(model.lots.length)]!;
      if (refundedSources.has(lot.source)) continue;
      const amount = 1 + next(lot.bought);
      const run = () =>
        as(acct, (tx) =>
          clawback(tx, {
            accountId: acct,
            amount,
            sourceEventId: lot.source,
          }),
        );
      const taken = model.refund(lot.source, amount);
      log.push(`refund ${amount} of ${lot.source}, takes ${taken}`);
      const result = await run();
      expect(result).toMatchObject({ clawedBack: taken, idempotent: false });
      refundedSources.add(lot.source);
      done.push(run);
    } else if (kind === 7) {
      const days = 1 + next(15);
      log.push(`${days} days pass`);
      await passDays(acct, days);
      model.day += days;
    } else if (kind === 8) {
      const taken = model.sweep();
      log.push(`sweep takes ${taken}`);
      const swept = await as(acct, (tx) => sweepExpiredGrants(tx, acct));
      expect(swept.creditsExpired).toBe(taken);
    } else if (done.length > 0) {
      log.push("repeat an earlier operation");
      expect((await done[next(done.length)]!()).idempotent).toBe(true);
    }

    const real = await wallet(acct);
    expect(real).toEqual({
      balance: model.held(model.lots),
      spendable: model.held(model.lots.filter(model.live)),
    });
  }

  // Everything runs out in the end, and the four fates add up to what was bought.
  await passDays(acct, 1_000);
  model.day += 1_000;
  model.sweep();
  await as(acct, (tx) => sweepExpiredGrants(tx, acct));
  expect(await wallet(acct)).toEqual({ balance: 0, spendable: 0 });
  const ledger = await as(acct, (tx) => getLedger(tx, acct));
  const total = (types: string[]): number =>
    ledger
      .filter((e) => types.includes(e.event_type))
      .reduce((sum, e) => sum + e.amount, 0);
  expect(total(["codegen_debit"])).toBe(0 - model.spent);
  expect(total(["refund_clawback"])).toBe(0 - model.refunded);
  expect(total(["expiry_debit"])).toBe(0 - model.expired);
  expect(total(["purchase"])).toBe(
    model.spent + model.refunded + model.expired,
  );
  return log;
}

/** One provider refund per purchase, as `sourceEventId` allows. Sources are unique per sequence. */
const refundedSources = new Set<string>();

test("random purchases, spends, refunds, retries and expiries match the model", async () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const log = await runSequence(seed, 40);
    expect(log.length).toBeGreaterThan(20);
  }
});
