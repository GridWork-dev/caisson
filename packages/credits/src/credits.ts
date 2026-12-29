// Credit wallet operations. Integer-only. Debit-before-spend: the debit is recorded and the balance
// decremented atomically BEFORE the caller does the paid work; an empty or short balance throws 402
// and nothing is recorded. Idempotency uses `ON CONFLICT DO NOTHING RETURNING` so a retried
// grant/debit is absorbed WITHOUT aborting the surrounding transaction (a caught 23505 would poison
// it). Run inside `withTenant` so RLS scopes the ledger.
import { randomUUID } from "node:crypto";
import { withAdvisoryXactLock } from "@caisson-sh/jobs";
import {
  InsufficientCreditsError,
  ValidationError,
  type Credits,
  type RoundedMoney,
} from "@caisson-sh/kernel";
import { type FeatureTag, FeatureTagSchema } from "@caisson-sh/registry-schema";
import type { TenantExecutor } from "@caisson-sh/tenancy-rls";
// The pure half: the event-type vocabulary, the positive-integer money rule, and the FIFO waterfall
// this file's `debit` walks. It lives in its own database-free module so a client surface can
// import it (`@caisson-sh/credits/browser`) without the FIFO rule being reimplemented.
import { assertPositiveInt, planFifoDebit } from "./fifo.ts";
import type { DebitEventType, GrantEventType } from "./fifo.ts";

interface IdempotencySource {
  /** A provider event id (Stripe etc). Mutually exclusive with `idempotencyKey`. */
  sourceEventId?: string;
  /** A caller-supplied per-account key. Mutually exclusive with `sourceEventId`. */
  idempotencyKey?: string;
}

interface CreditInputBase extends IdempotencySource {
  accountId: string;
  /** Integer credit units, branded — mint via `asCredits` where a raw number becomes money. */
  amount: Credits;
  /**
   * Rounding provenance: the `{raw, mode, result}` record from the rounding site that produced
   * `amount` (ai-meter's ceil, `centsToCreditsProvenance`'s floor). Omitted → the row persists
   * NULL/NULL — the correct shape for an EXACT table-integer amount.
   */
  rounding?: RoundedMoney<number, Credits>;
  /**
   * Paddle per-line join key: the `txnitm_…` transaction-item id that granted this row's credits.
   * Set on a per-line one-time `purchase` grant so a later per-line adjustment refund can claw back
   * only THAT line's credits. Omitted for every other grant/debit → NULL.
   */
  lineItemId?: string;
  /**
   * The line's charged minor units: persisted alongside the per-line grant so a dollar-PARTIAL
   * refund can claw a proportional credit amount. Omitted → NULL.
   */
  lineChargedAmount?: number;
}

// Discriminated on `eventType` so a `feature` tag is REQUIRED with feature_grant/feature_debit and
// FORBIDDEN (`feature?: never`) on a legacy specific type — mirroring the DB `credit_event_feature_iff`
// CHECK at compile time (a typo is a type error too). `feature` stays payload: idempotency is unchanged.
interface GrantInputBase extends CreditInputBase {
  /**
   * When this grant's credits expire. Omitted → issue time + 12 months, computed application-side
   * (keeps the 12-month constant out of SQL; a grant class with a different lifetime passes its own
   * instant carve-out).
   */
  expiresAt?: Date;
}

export type GrantInput =
  | (GrantInputBase & {
      eventType: "purchase" | "sub_allotment" | "topup";
      feature?: never;
    })
  | (GrantInputBase & { eventType: "feature_grant"; feature: FeatureTag });

export type DebitInput =
  | (CreditInputBase & {
      eventType: "codegen_debit" | "ai_feature_debit";
      feature?: never;
    })
  | (CreditInputBase & { eventType: "feature_debit"; feature: FeatureTag });

export interface CreditResult {
  balance: number;
  /** True when this call was a no-op replay of an already-applied event. */
  idempotent: boolean;
}

function idemColumns({ sourceEventId, idempotencyKey }: IdempotencySource): {
  sourceEventId: string | null;
  idempotencyKey: string | null;
} {
  const hasSource = sourceEventId !== undefined;
  const hasKey = idempotencyKey !== undefined;
  if (hasSource === hasKey) {
    throw new ValidationError(
      "provide exactly one of sourceEventId / idempotencyKey",
      {
        field: "idempotency",
      },
    );
  }
  return {
    sourceEventId: sourceEventId ?? null,
    idempotencyKey: idempotencyKey ?? null,
  };
}

/**
 * Resolve the `feature` payload column, fail-closed. A feature_debit/feature_grant MUST carry a
 * tag validated against the registered set; a legacy specific type MUST NOT carry one (mirrors the
 * DB `credit_event_feature_iff` CHECK). This runs BEFORE the ledger insert — an unregistered/typo
 * tag throws with no ledger write — and is the runtime backstop to the compile-time discriminated
 * union (a non-literal caller can still reach here with a bad value).
 */
function featureColumn(
  eventType: GrantEventType | DebitEventType,
  feature: FeatureTag | undefined,
): string | null {
  const isFeatureEvent =
    eventType === "feature_debit" || eventType === "feature_grant";
  if (!isFeatureEvent) {
    if (feature !== undefined) {
      throw new ValidationError(
        "feature tag is only valid on feature_debit / feature_grant",
        { field: "feature" },
      );
    }
    return null;
  }
  if (feature === undefined) {
    throw new ValidationError(
      "feature_debit / feature_grant require a feature tag",
      { field: "feature" },
    );
  }
  // Validate against the registered set (registry seam). z.enum rejects any non-member, so a typo
  // or unregistered action fails closed here — it can never mint a silent meter.
  const parsed = FeatureTagSchema.safeParse(feature);
  if (!parsed.success) {
    throw new ValidationError(
      `unregistered feature tag: ${JSON.stringify(feature)}`,
      { field: "feature" },
    );
  }
  return parsed.data;
}

export async function balance(
  tx: TenantExecutor,
  accountId: string,
): Promise<number> {
  const r = await tx.query<{ balance: number }>(
    `SELECT balance FROM credit_wallet WHERE account_id = $1`,
    [accountId],
  );
  return r.rows[0]?.balance ?? 0;
}

/**
 * Lock the account's wallet until the transaction ends, and return its balance. `debit`, `returnDebit`,
 * `clawback` and the expiry sweep take this lock first. Take it yourself when a check of your own must
 * still be true at the debit. An account without a wallet has nothing to lock and nothing to spend.
 */
export async function lockWallet(
  tx: TenantExecutor,
  accountId: string,
): Promise<number> {
  const r = await tx.query<{ balance: number }>(
    `SELECT balance FROM credit_wallet WHERE account_id = $1 FOR UPDATE`,
    [accountId],
  );
  return r.rows[0]?.balance ?? 0;
}

/**
 * The current SPENDABLE balance: the LOWER of the two floors `debit()` itself enforces — the FIFO
 * remaining-sum over UNEXPIRED grants, and the raw `credit_wallet.balance` aggregate. Neither floor
 * alone is correct as a display figure:
 *   - the aggregate only decrements once a day (`sweepExpiredGrants`'s cron sweep), so between a
 *     grant's expiry and the next sweep it OVERSTATES what's spendable (the original G37 gap);
 *   - the FIFO remaining-sum can OVERSTATE it for an account refunded by a version of this package
 *     that wrote no `grant_consumption` rows for a clawback: there the per-grant remainders can sum
 *     to MORE than the wallet, and that excess is not spendable. It ends when those grants expire.
 * `debit()` 402s on whichever floor is tighter; a display figure has to agree, or it promises
 * more than a debit will actually cover. This is a read-time fix: a plain read, no sweep/write
 * triggered from a page render (the alternative, sweep-before-read, belongs to an operator
 * MUTATION — a page GET stays read-only).
 */
export async function spendableBalance(
  tx: TenantExecutor,
  accountId: string,
): Promise<number> {
  const r = await tx.query<{ total: number }>(
    `SELECT COALESCE(SUM(g.amount - COALESCE(gc.consumed, 0)), 0)::int AS total
     FROM credit_event g
     LEFT JOIN (
       SELECT grant_event_id, SUM(amount) AS consumed
       FROM grant_consumption
       GROUP BY grant_event_id
     ) gc ON gc.grant_event_id = g.id
     WHERE g.account_id = $1 AND g.amount > 0 AND g.expires_at > now()`,
    [accountId],
  );
  const fifoRemaining = r.rows[0]?.total ?? 0;
  const walletAggregate = await balance(tx, accountId);
  return Math.min(fifoRemaining, walletAggregate);
}

async function insertEvent(
  tx: TenantExecutor,
  row: {
    accountId: string;
    eventType: string;
    amount: number;
    feature: string | null;
    sourceEventId: string | null;
    idempotencyKey: string | null;
    /** Rounding provenance — absent → NULL/NULL (the DB CHECK keeps the pair coherent). */
    rounding?: RoundedMoney<number, Credits> | undefined;
    /** Grant expiry instant — set on grant rows, NULL on debits/clawbacks. */
    expiresAt?: Date | undefined;
    /** Paddle per-line join key — the `txnitm_…` that granted/refunded this row. */
    lineItemId?: string | undefined;
    /** The line's charged minor units — the proportional-refund divisor. */
    lineChargedAmount?: number | undefined;
  },
): Promise<string | null> {
  // ON CONFLICT DO NOTHING: a duplicate idempotency key returns zero rows instead of raising —
  // the transaction stays usable (null = replay, else the fresh row's id — the FIFO consumption
  // writer needs the debit event id). `feature` is payload — NOT part of either idempotency index.
  //
  // `expires_at` is referenced unconditionally (like the rounding columns): every bootstrap of the
  // table must apply CREDIT_EXPIRY_MIGRATION_SQL. The per-line columns stay referenced ONLY when a
  // caller supplies them (the Paddle per-line purchase/refund path) — a DB bootstrapped without
  // CREDIT_LINE_ITEM_MIGRATION_SQL (they never touch a line item) is untouched.
  const line =
    row.lineItemId !== undefined || row.lineChargedAmount !== undefined;
  //
  // An idempotency key belongs to one operation. Reusing a grant's key for a debit would read as a
  // replay and take nothing, so a key held by another kind of event is refused.
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO credit_event (id, account_id, event_type, amount, feature, source_event_id, idempotency_key, rounding_raw, rounding_mode, expires_at${line ? ", line_item_id, line_charged_amount" : ""})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10${line ? ", $11, $12" : ""})
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      randomUUID(),
      row.accountId,
      row.eventType,
      row.amount,
      row.feature,
      row.sourceEventId,
      row.idempotencyKey,
      row.rounding?.raw ?? null,
      row.rounding?.mode ?? null,
      row.expiresAt ?? null,
      ...(line ? [row.lineItemId ?? null, row.lineChargedAmount ?? null] : []),
    ],
  );
  const id = inserted.rows[0]?.id ?? null;
  if (id === null) await isRecorded(tx, row.accountId, row.eventType, row);
  return id;
}

/** Issue + 12 months — the default grant lifetime, computed application-side. */
function defaultGrantExpiry(): Date {
  const d = new Date();
  d.setMonth(d.getMonth() + 12);
  return d;
}

/** Grant credits (purchase / subscription allotment / top-up). Idempotent; never double-grants. */
export async function grant(
  tx: TenantExecutor,
  input: GrantInput,
): Promise<CreditResult> {
  assertPositiveInt(input.amount);
  const idem = idemColumns(input);
  const feature = featureColumn(input.eventType, input.feature);
  const fresh = await insertEvent(tx, {
    accountId: input.accountId,
    eventType: input.eventType,
    amount: input.amount,
    feature,
    rounding: input.rounding,
    expiresAt: input.expiresAt ?? defaultGrantExpiry(),
    lineItemId: input.lineItemId,
    lineChargedAmount: input.lineChargedAmount,
    ...idem,
  });
  if (fresh === null)
    return { balance: await balance(tx, input.accountId), idempotent: true };

  const r = await tx.query<{ balance: number }>(
    `INSERT INTO credit_wallet (account_id, balance) VALUES ($1, $2)
     ON CONFLICT (account_id) DO UPDATE SET balance = credit_wallet.balance + $2
     RETURNING balance`,
    [input.accountId, input.amount],
  );
  return { balance: r.rows[0]?.balance ?? input.amount, idempotent: false };
}

/**
 * A grant's id + remaining (un-consumed) credits, in FIFO burn order: `created_at ASC, expires_at
 * ASC, id ASC` — oldest first; on an issue-time tie (a real case: multi-item cart lines share one
 * transaction `created_at`) the sooner-expiring grant burns first; the UUID id is the final
 * deterministic tie-break. Only unexpired grants (`expires_at > now()`)
 * are returned — an expired grant's residue is NEVER spendable (it belongs to the expiry sweep).
 * Remaining is always derived from `grant_consumption` writes, never a mutated column.
 */
async function unexpiredGrantsFifo(
  tx: TenantExecutor,
  accountId: string,
): Promise<{ id: string; remaining: number }[]> {
  const r = await tx.query<{ id: string; remaining: number }>(
    `SELECT g.id, (g.amount - COALESCE(SUM(gc.amount), 0))::int AS remaining
     FROM credit_event g
     LEFT JOIN grant_consumption gc ON gc.grant_event_id = g.id
     WHERE g.account_id = $1 AND g.amount > 0 AND g.expires_at > now()
     GROUP BY g.id, g.amount, g.created_at, g.expires_at
     HAVING g.amount - COALESCE(SUM(gc.amount), 0) > 0
     ORDER BY g.created_at ASC, g.expires_at ASC, g.id ASC`,
    [accountId],
  );
  return r.rows;
}

/** Write one `grant_consumption` row attributing `amount` of `debitEventId` to `grantEventId`. */
async function insertConsumption(
  tx: TenantExecutor,
  row: {
    accountId: string;
    grantEventId: string;
    debitEventId: string;
    amount: number;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO grant_consumption (id, account_id, grant_event_id, debit_event_id, amount)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      randomUUID(),
      row.accountId,
      row.grantEventId,
      row.debitEventId,
      row.amount,
    ],
  );
}

/** Whether an event of this kind already holds this id or key. Throws when another kind holds the key. */
async function isRecorded(
  tx: TenantExecutor,
  accountId: string,
  eventType: string,
  idem: { sourceEventId: string | null; idempotencyKey: string | null },
): Promise<boolean> {
  const r = await tx.query<{ event_type: string }>(
    `SELECT event_type FROM credit_event
     WHERE account_id = $1 AND ((event_type = $2 AND source_event_id = $3) OR idempotency_key = $4)`,
    [accountId, eventType, idem.sourceEventId, idem.idempotencyKey],
  );
  const heldBy = r.rows[0]?.event_type;
  if (heldBy !== undefined && heldBy !== eventType) {
    throw new ValidationError(
      `idempotencyKey is already used by a ${heldBy} of this account`,
      { field: "idempotencyKey" },
    );
  }
  return heldBy !== undefined;
}

/**
 * Debit credits before the paid work. Atomic floor: the balance only decrements when it can
 * cover the amount, else 402 and the whole transaction rolls back (no debit recorded).
 * Idempotent on the supplied key/source.
 *
 * FIFO materialization: the debit walks the account's UNEXPIRED grants in burn order and records
 * which grant(s) it consumed as `grant_consumption` rows, splitting across grants when one
 * remainder can't cover it. Two floors both apply, both 402:
 *  - unexpired remaining — a debit never draws from an expired grant, even when the raw wallet
 *    aggregate is larger (the aggregate may lag the expiry sweep);
 *  - the wallet aggregate — unchanged debit-before-spend (a clawback written before clawbacks were
 *    attributed to grants leaves the wallet below the per-grant remainders; the wallet stays the
 *    money floor).
 * Concurrency: the wallet row is locked FOR UPDATE (the `clawback` precedent) BEFORE the FIFO
 * read, serializing concurrent debits per account so two debits can never both consume the same
 * grant remainder.
 */
export async function debit(
  tx: TenantExecutor,
  input: DebitInput,
): Promise<CreditResult> {
  assertPositiveInt(input.amount);
  const idem = idemColumns(input);
  const feature = featureColumn(input.eventType, input.feature);

  // Per-account debit serialization — must precede the FIFO read (see the function comment).
  // A missing wallet row (never granted) locks nothing and falls through to the 402 below.
  const current = await lockWallet(tx, input.accountId);
  const grants = await unexpiredGrantsFifo(tx, input.accountId);
  const plan = planFifoDebit(grants, input.amount);
  // Both 402 floors come BEFORE the first write. A caller that catches the error and commits anyway
  // must not keep a debit that never left the wallet, nor get `idempotent: true` for it next time.
  //
  // Negated form: anything that is not provably "covered in full" must take the throw. A bare
  // `shortfall > 0` reads false for NaN and would fall through to the wallet UPDATE.
  if (!(plan.shortfall <= 0) || !(current >= input.amount)) {
    // A repeat of a debit that went through is a repeat, also when the balance is short by now.
    if (await isRecorded(tx, input.accountId, input.eventType, idem)) {
      return { balance: current, idempotent: true };
    }
    // 402 with what could be spent: the lower of the two floors. The wallet aggregate may still carry
    // not-yet-swept expired residue, and an old, unattributed clawback may have outrun the per-grant
    // remainders.
    throw new InsufficientCreditsError(
      input.amount,
      Math.min(current, plan.covered),
    );
  }

  const fresh = await insertEvent(tx, {
    accountId: input.accountId,
    eventType: input.eventType,
    amount: -input.amount,
    feature,
    rounding: input.rounding,
    ...idem,
  });
  if (fresh === null) return { balance: current, idempotent: true };
  for (const draw of plan.draws) {
    await insertConsumption(tx, {
      accountId: input.accountId,
      grantEventId: draw.grantId,
      debitEventId: fresh,
      amount: draw.taken,
    });
  }
  const updated = await tx.query<{ balance: number }>(
    `UPDATE credit_wallet SET balance = balance - $2
     WHERE account_id = $1 AND balance >= $2
     RETURNING balance`,
    [input.accountId, input.amount],
  );
  if (updated.rows.length === 0) {
    // Unreachable while the FOR UPDATE lock pins the balance checked above — fail closed.
    throw new InsufficientCreditsError(
      input.amount,
      await balance(tx, input.accountId),
    );
  }
  return { balance: updated.rows[0]?.balance ?? 0, idempotent: false };
}

/** A debit as the ledger holds it. */
export interface RecordedDebit {
  /** Credits taken, a positive integer. */
  amount: number;
  /** The value `amount` was rounded from, when the caller recorded it. */
  roundingRaw: number | null;
  at: Date;
  /** True inside the transaction that took it: an error there undoes the debit as well. */
  uncommitted: boolean;
}

/** What was really taken under a debit's `idempotencyKey`, or null when there is no such debit. */
export async function readDebit(
  tx: TenantExecutor,
  accountId: string,
  idempotencyKey: string,
): Promise<RecordedDebit | null> {
  const r = await tx.query<{
    amount: number;
    rounding_raw: number | null;
    created_at: string | Date;
    uncommitted: boolean;
  }>(
    // `created_at` defaults to now(), which is the start of the transaction that wrote the row.
    `SELECT -amount AS amount, rounding_raw, created_at, created_at = now() AS uncommitted
     FROM credit_event
     WHERE account_id = $1 AND idempotency_key = $2 AND amount < 0`,
    [accountId, idempotencyKey],
  );
  const row = r.rows[0];
  if (row === undefined) return null;
  return {
    amount: row.amount,
    roundingRaw: row.rounding_raw,
    at: new Date(row.created_at),
    uncommitted: row.uncommitted,
  };
}

export interface ReturnDebitInput {
  accountId: string;
  /** The `idempotencyKey` of the `feature_debit` the credits come back from. */
  debitKey: string;
  /** Credits to give back. At most what that debit still holds is returned. */
  amount: Credits;
  /** This call's own key: a repeat returns nothing more. */
  idempotencyKey: string;
  rounding?: RoundedMoney<number, Credits>;
}

export interface ReturnDebitResult extends CreditResult {
  /** Credits given back: `min(amount, what the debit still holds)`, 0 when there is no such debit. */
  returned: number;
}

/**
 * Give back the unused part of an earlier `feature_debit`, for example a hold that was larger than the
 * final cost. The credits go back into the grants they were taken from, last taken first, so they keep
 * their expiry and their place in the burn order, as if the debit had been smaller from the start.
 * Credits whose grant expired in the meantime come back expired and leave with the next sweep.
 *
 * The ledger keeps both facts: the debit stays, and one `feature_grant` entry records the return. That
 * entry is not a grant of its own (it has no `expires_at`, which every spendable grant has). Only the
 * debit's `grant_consumption` rows shrink, to what it consumed in the end. Run inside `withTenant`.
 */
export async function returnDebit(
  tx: TenantExecutor,
  input: ReturnDebitInput,
): Promise<ReturnDebitResult> {
  assertPositiveInt(input.amount);
  // Same per-account serialization as `debit`: lock the wallet row before reading any remainder.
  const current = await lockWallet(tx, input.accountId);
  // Before the debit is read: after a full return nothing is left on it, and a repeat is still a repeat.
  const isRepeat = await isRecorded(tx, input.accountId, "feature_grant", {
    sourceEventId: null,
    idempotencyKey: input.idempotencyKey,
  });
  if (isRepeat) return { balance: current, idempotent: true, returned: 0 };
  const held = await tx.query<{
    id: string;
    remaining: number;
    feature: string;
  }>(
    `SELECT gc.id, gc.amount AS remaining, d.feature
     FROM credit_event d
     JOIN grant_consumption gc ON gc.debit_event_id = d.id
     JOIN credit_event g ON g.id = gc.grant_event_id
     WHERE d.account_id = $1 AND d.idempotency_key = $2 AND d.event_type = 'feature_debit'
     ORDER BY g.created_at DESC, g.expires_at DESC, g.id DESC`,
    [input.accountId, input.debitKey],
  );
  const { draws, covered } = planFifoDebit(held.rows, input.amount);
  const feature = held.rows[0]?.feature;
  if (covered === 0 || feature === undefined) {
    return { balance: current, idempotent: false, returned: 0 };
  }
  const fresh = await insertEvent(tx, {
    accountId: input.accountId,
    eventType: "feature_grant",
    amount: covered,
    feature,
    sourceEventId: null,
    idempotencyKey: input.idempotencyKey,
    rounding: input.rounding,
  });
  if (fresh === null) {
    return { balance: current, idempotent: true, returned: 0 };
  }
  for (const draw of draws) {
    // `grant_consumption` holds positive amounts only: a row given back in full goes away.
    const kept = await tx.query<{ id: string }>(
      `UPDATE grant_consumption SET amount = amount - $2 WHERE id = $1 AND amount > $2 RETURNING id`,
      [draw.grantId, draw.taken],
    );
    if (kept.rows.length === 0) {
      await tx.query(`DELETE FROM grant_consumption WHERE id = $1`, [
        draw.grantId,
      ]);
    }
  }
  const r = await tx.query<{ balance: number }>(
    `UPDATE credit_wallet SET balance = balance + $2 WHERE account_id = $1 RETURNING balance`,
    [input.accountId, covered],
  );
  if (r.rows.length === 0) {
    throw new ValidationError("returnDebit: the account has no wallet");
  }
  return {
    balance: r.rows[0]?.balance ?? covered,
    idempotent: false,
    returned: covered,
  };
}

export interface LedgerEntry {
  id: string;
  event_type: string;
  amount: number;
  /** The registered feature tag for a feature_debit/feature_grant; null otherwise. */
  feature: string | null;
  source_event_id: string | null;
  idempotency_key: string | null;
  /** ISO-8601 instant the event was recorded — the row's own `created_at`, the same column the query
   * orders by. Added for the customer-dashboard ledger view, which needs a real timestamp per entry
   * rather than fabricating one. */
  created_at: string;
}

/**
 * The append-only ledger for an account, oldest first. `sum(amount)` equals the balance. Entries with the
 * same `created_at` (one transaction, or two in the same instant) come in a fixed order: additions, then
 * deductions, then entries of amount 0, and by `id` within each. The sum of the entries of one instant is
 * right at its end; in between, the order says nothing about which came first.
 */
export async function getLedger(
  tx: TenantExecutor,
  accountId: string,
): Promise<LedgerEntry[]> {
  // `created_at` comes back as a driver-native `timestamptz` value — a JS `Date` instance on both
  // PGlite and node-postgres, NOT a string, despite the column being declared `string` on the
  // wire-facing `LedgerEntry` type. Normalize explicitly rather than trust the raw row shape (the
  // type-checker cannot catch a driver returning a different runtime type than its declared one).
  const r = await tx.query<
    Omit<LedgerEntry, "created_at"> & { created_at: unknown }
  >(
    `SELECT id, event_type, amount, feature, source_event_id, idempotency_key, created_at
     FROM credit_event WHERE account_id = $1 ORDER BY created_at,
       CASE WHEN amount > 0 THEN 0 WHEN amount < 0 THEN 1 ELSE 2 END, id`,
    [accountId],
  );
  return r.rows.map((row) => ({
    ...row,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  }));
}

/**
 * Sum the credits GRANTED (positive amounts) under a given provider source event id, for an
 * account. The provenance lookup a refund uses to learn how much a one-time purchase granted: a
 * one-time purchase grant lands as a `purchase` event keyed `source_event_id = <PaymentIntent id>`,
 * so the refund passes that same id here. Returns 0 when nothing was granted under it. Run inside
 * `withTenant` (RLS scopes the read to the account).
 */
export async function creditsGrantedBySource(
  tx: TenantExecutor,
  accountId: string,
  sourceEventId: string,
): Promise<number> {
  const r = await tx.query<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0)::int AS total
     FROM credit_event
     WHERE account_id = $1 AND source_event_id = $2 AND amount > 0`,
    [accountId, sourceEventId],
  );
  return r.rows[0]?.total ?? 0;
}

/**
 * Sum ALL credits already CLAWED BACK against a purchase, for an account — symmetric
 * across BOTH claw directions, since a purchase's clawbacks can arrive in either order:
 *   - a whole-transaction `type:'full'` adjustment claws by the transaction's OWN `paymentId`,
 *     recorded with `line_item_id` NULL (`source_event_id = paymentId`);
 *   - a per-line partial claw is recorded under a DIFFERENT source key
 *     (`${adjustmentId}:${itemId}`) but tagged with the line's OWN `line_item_id`.
 * Neither key alone sees the other: `source_event_id = paymentId` misses the per-line rows (their
 * key is the adjustment:item pair), and filtering by line_item_id alone misses the NULL-line
 * whole-txn row. This ORs both, so whichever clawback direction landed first is visible to
 * whichever lands second — `creditsGrantedBySource(paymentId)` minus this is the purchase's TRUE
 * outstanding remainder no matter the delivery order, closing the reversed-delivery over-claw this
 * function's name once left open. A `txnitm_…` line-item id is globally unique per transaction
 * line, so the line_item_id-scoped half can never cross into another purchase's lines, and
 * `source_event_id` equality only ever matches a whole-txn clawback's own row (a per-line
 * clawback's key always contains a `:`, never equal to a bare payment id). Returns 0 when the
 * purchase granted no per-line-keyed rows and no whole-txn claw has landed — the pre-existing
 * scalar whole-refund behavior for that case is unchanged. Run inside `withTenant`.
 */
export async function creditsClawedForSource(
  tx: TenantExecutor,
  accountId: string,
  sourceEventId: string,
): Promise<number> {
  const r = await tx.query<{ clawed: number }>(
    `SELECT COALESCE(-SUM(amount), 0)::int AS clawed
     FROM credit_event
     WHERE account_id = $1 AND amount < 0
       AND (
         source_event_id = $2
         OR line_item_id IN (
           SELECT DISTINCT line_item_id FROM credit_event
           WHERE account_id = $1 AND source_event_id = $2 AND amount > 0
             AND line_item_id IS NOT NULL AND line_item_id <> ''
         )
       )`,
    [accountId, sourceEventId],
  );
  return r.rows[0]?.clawed ?? 0;
}

/**
 * The purchase's still-outstanding claw amount — the read-then-claw TOCTOU guard:
 * `granted - alreadyClawed`, floored at 0, computed UNDER an account+purchase advisory lock.
 *
 * The bug this closes: `creditsGrantedBySource`/`creditsClawedForSource` are plain SELECTs with no
 * lock. A purchase's clawback is triggered from THREE call sites — the refund webhook's
 * whole-transaction branch (`sourceEventId = paymentId`), its per-line branch (per-item keys
 * `${adjustmentId}:${itemId}`), and the admin `purchase_revoke` action (`sourceEventId =
 * purchaseId`) — and the whole-txn/admin pair share a key (deduped by `credit_event_source_uniq`)
 * but the per-line keys DO NOT. Two of these racing the SAME purchase concurrently (e.g. an
 * operator revoke racing the refund webhook's per-line adjustment) can each read a stale
 * `alreadyClawed=0`, each compute the FULL outstanding amount, and each call `clawback()` with a
 * DIFFERENT key — the unique index does not dedupe them. `clawback()`'s own `SELECT balance FOR
 * UPDATE` bounds each individual write to the CURRENT wallet balance (never negative), but because
 * the wallet is a fungible pool across ALL of an account's purchases, the SECOND racer's
 * stale-computed "remaining" can still claw an UNRELATED purchase's unspent credits out of the same
 * wallet once the first racer's claw has already fully settled this purchase.
 *
 * The fix: acquire the advisory lock keyed `(accountId, purchaseSourceEventId)` FIRST — mirroring
 * `withAdvisoryXactLock`'s check-then-enqueue guard — so a second racer blocks until the first
 * commits, and by the time it re-reads `alreadyClawed` (inside this same locked section) it
 * observes the first claw's already-committed row and correctly returns 0. All three call sites
 * route through this ONE function rather than each re-deriving the bound. Run inside `withTenant`.
 */
export async function outstandingClaw(
  tx: TenantExecutor,
  accountId: string,
  purchaseSourceEventId: string,
): Promise<number> {
  return withAdvisoryXactLock(
    tx,
    `credits:claw:${accountId}:${purchaseSourceEventId}`,
    async () => {
      const granted = await creditsGrantedBySource(
        tx,
        accountId,
        purchaseSourceEventId,
      );
      const alreadyClawed = await creditsClawedForSource(
        tx,
        accountId,
        purchaseSourceEventId,
      );
      return Math.max(0, granted - alreadyClawed);
    },
  );
}

/**
 * Per-line credit ledger for a Paddle transaction item. `line_item_id` (`txnitm_…`) is globally
 * unique per transaction line, so filtering on it alone yields exactly one purchase's one line: the
 * `granted` positive `purchase` credits, the `clawed` sum of any prior per-line `refund_clawback`
 * debits, and the `charged` minor units (the proportional divisor). A refund reads this to claw
 * back at most the line's still-un-clawed grant — never spilling onto other lines' fungible
 * balance. Run inside `withTenant` (RLS scopes the read to the account).
 */
export interface LineCreditLedger {
  /** Positive credits this line granted at purchase time. */
  granted: number;
  /** Credits already clawed back from this line by prior per-line refunds (a non-negative integer). */
  clawed: number;
  /** The line's charged minor units — the divisor for a proportional partial-refund claw; 0 if unknown. */
  charged: number;
}

export async function lineCreditLedger(
  tx: TenantExecutor,
  accountId: string,
  lineItemId: string,
): Promise<LineCreditLedger> {
  const r = await tx.query<{
    granted: number;
    clawed: number;
    charged: number;
  }>(
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0)::int AS granted,
       COALESCE(-SUM(amount) FILTER (WHERE amount < 0), 0)::int AS clawed,
       COALESCE(MAX(line_charged_amount), 0)::int AS charged
     FROM credit_event
     WHERE account_id = $1 AND line_item_id = $2`,
    [accountId, lineItemId],
  );
  const row = r.rows[0];
  return {
    granted: row?.granted ?? 0,
    clawed: row?.clawed ?? 0,
    charged: row?.charged ?? 0,
  };
}

export interface ClawbackInput extends IdempotencySource {
  accountId: string;
  /** Credits originally granted by the refunded purchase (a positive integer). */
  amount: number;
  /**
   * Paddle per-line join key: the `txnitm_…` this clawback reverses. Set on a per-line refund so
   * `lineCreditLedger` can bound a later same-line claw; omitted on a whole-transaction refund
   * (keyed by the payment id) → NULL.
   */
  lineItemId?: string;
  /**
   * Rounding provenance for a PROPORTIONAL dollar-partial claw: `{raw, mode:"down"}` — recorded so
   * a floored `floor(granted * refunded / charged)` claw is auditable. Omitted on a full/exact claw
   * → NULL/NULL.
   */
  rounding?: RoundedMoney<number, Credits>;
}

export interface ClawbackResult {
  /** The wallet balance after the clawback. */
  balance: number;
  /** Credits actually reclaimed — `min(amount, prior balance)`; 0 when the customer already spent them. */
  clawedBack: number;
  /** True when this was a no-op replay (the refund's compensating debit already landed). */
  idempotent: boolean;
}

/** Every grant that still holds credits, in the order a clawback takes from them. */
async function clawbackHoldings(
  tx: TenantExecutor,
  input: ClawbackInput,
): Promise<{ id: string; remaining: number }[]> {
  // The per-line column exists only where CREDIT_LINE_ITEM_MIGRATION_SQL ran, so it is named only
  // when the caller refunds a line. An idempotency-key clawback names no purchase ($2 is NULL).
  const refunded =
    input.lineItemId !== undefined
      ? "g.line_item_id IS NOT DISTINCT FROM $2"
      : "g.source_event_id IS NOT DISTINCT FROM $2 AND $2 IS NOT NULL";
  const r = await tx.query<{ id: string; remaining: number }>(
    `SELECT g.id, (g.amount - COALESCE(SUM(gc.amount), 0))::int AS remaining
     FROM credit_event g
     LEFT JOIN grant_consumption gc ON gc.grant_event_id = g.id
     WHERE g.account_id = $1 AND g.amount > 0 AND g.expires_at IS NOT NULL
     GROUP BY g.id
     HAVING g.amount - COALESCE(SUM(gc.amount), 0) > 0
     ORDER BY (${refunded}) DESC, (g.expires_at > now()) DESC,
       g.created_at ASC, g.expires_at ASC, g.id ASC`,
    [input.accountId, input.lineItemId ?? input.sourceEventId ?? null],
  );
  return r.rows;
}

/**
 * Claw back UNSPENT credits granted by a refunded purchase. Writes exactly ONE compensating
 * `refund_clawback` ledger entry of `min(amount, currentBalance)` — NEVER pushing the wallet
 * negative: if the customer already spent some or all of those credits, only the remainder is
 * reclaimed. A refund that finds an empty wallet still writes its entry, with amount 0 (this needs
 * CREDIT_ZERO_CLAWBACK_MIGRATION_SQL): that entry is what makes the call idempotent on the supplied
 * id/key, so the same refund delivered again never reaches credits bought later. Append-only: the
 * clawback is a new compensating entry, not a mutation of the original grant. Run inside
 * `withTenant` so the decrement is RLS-scoped + atomic with the surrounding refund transaction.
 *
 * FIFO coherence: the reclaimed credits are attributed to grants as `grant_consumption` rows, so the
 * per-grant remainders keep summing to the wallet and a refunded grant has nothing left to expire.
 * The refunded purchase's own grants give first (matched by `lineItemId`, else by `sourceEventId`);
 * what they no longer hold comes from the other unexpired grants, oldest first, and last from
 * expired grants the sweep has not closed yet.
 */
export async function clawback(
  tx: TenantExecutor,
  input: ClawbackInput,
): Promise<ClawbackResult> {
  assertPositiveInt(input.amount);
  const idem = idemColumns(input);
  // LOCK the wallet row before reading the balance, so a concurrent debit cannot decrement it between
  // the read and the compensating UPDATE — otherwise the ledger row could land with no matching wallet
  // decrement, diverging sum(ledger) from balance (mirrors `debit`'s safety). A missing row → 0 (no-op).
  const current = await lockWallet(tx, input.accountId);
  const actual = Math.min(input.amount, current);
  const fresh = await insertEvent(tx, {
    accountId: input.accountId,
    eventType: "refund_clawback",
    amount: 0 - actual, // not `-actual`: an empty wallet must store 0, never -0
    feature: null,
    rounding: input.rounding,
    lineItemId: input.lineItemId,
    ...idem,
  });
  if (!fresh) {
    // A re-delivered refund on the same id — the compensating debit already landed; do not repeat it.
    return { balance: current, clawedBack: 0, idempotent: true };
  }
  // Fully spent (or empty wallet): the refund is recorded and there is nothing to take.
  if (actual === 0)
    return { balance: current, clawedBack: 0, idempotent: false };
  const holdings = await clawbackHoldings(tx, input);
  // A balance above the sum of the remainders (a debit kept after its 402 was swallowed) leaves a
  // shortfall: attribute what the grants hold, the wallet UPDATE below still takes the full amount.
  for (const draw of planFifoDebit(holdings, actual).draws) {
    await insertConsumption(tx, {
      accountId: input.accountId,
      grantEventId: draw.grantId,
      debitEventId: fresh,
      amount: draw.taken,
    });
  }
  // We hold the row lock and actual <= current (the locked balance), so the guarded UPDATE matches.
  const r = await tx.query<{ balance: number }>(
    `UPDATE credit_wallet SET balance = balance - $2
     WHERE account_id = $1 AND balance >= $2
     RETURNING balance`,
    [input.accountId, actual],
  );
  if (r.rows.length === 0) {
    // Unreachable while the FOR UPDATE lock pins balance >= actual — but fail closed (roll back the
    // compensating debit) rather than return a fabricated balance with an orphaned ledger row.
    throw new ValidationError(
      "clawback: wallet decrement matched no row despite the row lock",
    );
  }
  return {
    balance: r.rows[0]?.balance ?? current - actual,
    clawedBack: actual,
    idempotent: false,
  };
}

export interface ExpiringSoon {
  /** Sum of unexpired remaining credits whose grant expires within the window. */
  credits: number;
  /** ISO-8601 instant of the soonest such expiry; null when nothing is expiring. */
  soonestExpiresAt: string | null;
}

/**
 * The dashboard-badge read: unexpired remaining credits expiring within `withinDays` (default 30).
 * Remaining is derived per grant from `grant_consumption` — the same waterfall `debit` writes — so
 * the badge matches what a debit could actually still spend.
 */
export async function expiringSoon(
  tx: TenantExecutor,
  accountId: string,
  withinDays = 30,
): Promise<ExpiringSoon> {
  const cutoff = new Date(Date.now() + withinDays * 24 * 60 * 60 * 1000);
  const r = await tx.query<{ credits: number; soonest: unknown }>(
    `SELECT COALESCE(SUM(t.remaining), 0)::int AS credits, MIN(t.expires_at) AS soonest
     FROM (
       SELECT (g.amount - COALESCE(SUM(gc.amount), 0))::int AS remaining, g.expires_at
       FROM credit_event g
       LEFT JOIN grant_consumption gc ON gc.grant_event_id = g.id
       WHERE g.account_id = $1 AND g.amount > 0
         AND g.expires_at > now() AND g.expires_at <= $2
       GROUP BY g.id, g.amount, g.expires_at
       HAVING g.amount - COALESCE(SUM(gc.amount), 0) > 0
     ) t`,
    [accountId, cutoff],
  );
  const row = r.rows[0];
  const soonest = row?.soonest ?? null;
  return {
    credits: row?.credits ?? 0,
    soonestExpiresAt:
      soonest === null
        ? null
        : soonest instanceof Date
          ? soonest.toISOString()
          : String(soonest),
  };
}

export interface ExpirySweepResult {
  /** Grants whose residue was burned by this run (replays and zero-residue grants excluded). */
  grantsExpired: number;
  /** Total credits removed from the wallet by this run. */
  creditsExpired: number;
}

/**
 * The idempotent expiry sweep: for each EXPIRED grant with residue, write one `expiry_debit` ledger
 * event + a `grant_consumption` row and decrement the wallet — expired value is consumed by an
 * explicit ledger event, never silently excluded from reads. Idempotent per grant twice over:
 * consuming the residue zeroes it (a re-run selects nothing), and each burn of a grant has its own
 * idempotency key: `expiry:<grant id>`, then `expiry:<grant id>:2` when a later `returnDebit` put
 * credits back into a grant that was already swept.
 *
 * The run never removes more than `balance - unexpired remaining`, so credits that have not expired
 * cannot be burned for an expired grant. The bound matters for accounts refunded before clawbacks
 * were attributed to grants: their refunded grants still show a residue the wallet no longer holds.
 * Run inside `withTenant`.
 */
export async function sweepExpiredGrants(
  tx: TenantExecutor,
  accountId: string,
): Promise<ExpirySweepResult> {
  // Same per-account serialization as `debit`/`clawback`: lock the wallet row first.
  const locked = await lockWallet(tx, accountId);
  const unexpired = await unexpiredGrantsFifo(tx, accountId);
  let burnable = locked - unexpired.reduce((sum, g) => sum + g.remaining, 0);
  const expired = await tx.query<{
    id: string;
    residue: number;
    burns: number;
  }>(
    `SELECT g.id, (g.amount - COALESCE(SUM(gc.amount), 0))::int AS residue,
       COUNT(b.id)::int AS burns
     FROM credit_event g
     LEFT JOIN grant_consumption gc ON gc.grant_event_id = g.id
     LEFT JOIN credit_event b ON b.id = gc.debit_event_id AND b.event_type = 'expiry_debit'
     WHERE g.account_id = $1 AND g.amount > 0 AND g.expires_at <= now()
     GROUP BY g.id, g.amount, g.created_at, g.expires_at
     HAVING g.amount - COALESCE(SUM(gc.amount), 0) > 0
     ORDER BY g.created_at ASC, g.expires_at ASC, g.id ASC`,
    [accountId],
  );
  let grantsExpired = 0;
  let creditsExpired = 0;
  for (const g of expired.rows) {
    const burn = Math.min(g.residue, burnable);
    // The rest of the wallet belongs to unexpired grants. Stop WITHOUT spending this grant's
    // idempotency key, so a later sweep can still close it.
    if (!(burn > 0)) break;
    const eventId = await insertEvent(tx, {
      accountId,
      eventType: "expiry_debit",
      amount: -burn,
      feature: null,
      sourceEventId: null,
      idempotencyKey:
        g.burns === 0 ? `expiry:${g.id}` : `expiry:${g.id}:${g.burns + 1}`,
    });
    if (eventId === null) continue; // replay — this grant's expiry already landed
    await insertConsumption(tx, {
      accountId,
      grantEventId: g.id,
      debitEventId: eventId,
      amount: burn,
    });
    const updated = await tx.query<{ balance: number }>(
      `UPDATE credit_wallet SET balance = balance - $2
       WHERE account_id = $1 AND balance >= $2
       RETURNING balance`,
      [accountId, burn],
    );
    if (updated.rows.length === 0) {
      // Unreachable while the FOR UPDATE lock pins balance >= burn — fail closed (mirrors clawback).
      throw new ValidationError(
        "expiry sweep: wallet decrement matched no row despite the row lock",
      );
    }
    burnable -= burn;
    grantsExpired += 1;
    creditsExpired += burn;
  }
  return { grantsExpired, creditsExpired };
}

/**
 * The minimal structural slice of `@caisson-sh/email`'s `Emailer` port — declared locally so the
 * credits package needs no email dependency; any real `Emailer` satisfies it.
 */
export interface ExpiryNoticeEmailer {
  send(msg: {
    to: string;
    template: string;
    data: Record<string, unknown>;
  }): Promise<void>;
}

export interface ExpiryNoticeInput {
  /** Where the notice goes — resolved by the caller (credits knows accounts, not inboxes). */
  recipient: string;
  emailer: ExpiryNoticeEmailer;
  /** The CTA link — the customer credits dashboard. */
  dashboardUrl: string;
  /** Notice window in days before expiry (30). */
  withinDays?: number;
}

/**
 * The T-30d expiry-notice sweep: for each unexpired grant with remaining credits expiring within
 * the window that has NOT been noticed, insert the append-only `credit_expiry_notice` marker (`ON
 * CONFLICT DO NOTHING` — the PK is the grant id) and send the `credits-expiring` email.
 * Notified-once: the marker row gates the send; a replayed sweep inserts nothing and sends nothing.
 * The send runs INSIDE the transaction after the marker insert, so a failed send rolls the marker
 * back and the next sweep retries. Returns the number of notices sent.
 */
export async function sweepExpiryNotices(
  tx: TenantExecutor,
  accountId: string,
  input: ExpiryNoticeInput,
): Promise<number> {
  const withinDays = input.withinDays ?? 30;
  const cutoff = new Date(Date.now() + withinDays * 24 * 60 * 60 * 1000);
  const due = await tx.query<{
    id: string;
    remaining: number;
    expires_at: unknown;
  }>(
    `SELECT g.id, (g.amount - COALESCE(SUM(gc.amount), 0))::int AS remaining, g.expires_at
     FROM credit_event g
     LEFT JOIN grant_consumption gc ON gc.grant_event_id = g.id
     WHERE g.account_id = $1 AND g.amount > 0
       AND g.expires_at > now() AND g.expires_at <= $2
       AND NOT EXISTS (
         SELECT 1 FROM credit_expiry_notice n WHERE n.grant_event_id = g.id
       )
     GROUP BY g.id, g.amount, g.created_at, g.expires_at
     HAVING g.amount - COALESCE(SUM(gc.amount), 0) > 0
     ORDER BY g.created_at ASC, g.expires_at ASC, g.id ASC`,
    [accountId, cutoff],
  );
  let sent = 0;
  for (const g of due.rows) {
    const marked = await tx.query<{ grant_event_id: string }>(
      `INSERT INTO credit_expiry_notice (grant_event_id, account_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING grant_event_id`,
      [g.id, accountId],
    );
    if (marked.rows.length === 0) continue; // raced/replayed — already noticed
    const expiresOn = (
      g.expires_at instanceof Date
        ? g.expires_at
        : new Date(String(g.expires_at))
    )
      .toISOString()
      .slice(0, 10);
    await input.emailer.send({
      to: input.recipient,
      template: "credits-expiring",
      data: {
        credits: g.remaining,
        expiresOn,
        url: input.dashboardUrl,
      },
    });
    sent += 1;
  }
  return sent;
}
