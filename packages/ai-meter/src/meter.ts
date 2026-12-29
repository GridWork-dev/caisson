// The metered-inference money path: estimate → reserve → reconcile, over the append-only credit
// ledger (@caisson-sh/credits, generic `feature_debit`/`feature_grant` carrying the registered
// `inference_call` tag) plus the per-tenant spend window + circuit breaker.
//
//   reserve()  — checked breaker FIRST (open → 402, no provider call); estimate the cost; debit the
//                wallet pre-call (402 on a short wallet rolls the whole tenant transaction back, so a
//                failed reservation leaves NO trace); bump the atomic spend window; a crossed hard cap
//                trips the breaker so the NEXT reserve 402s.
//   reconcile()— true the charge to the provider's ACTUAL usage: a `feature_grant` refund, back into
//                the grants the hold was taken from, when the estimate over-reserved, a
//                `feature_debit` shortfall when it under-reserved, no credit row at all when the
//                delta is zero. The append-only `usage_event (account, call_id)` UNIQUE is the
//                idempotency anchor — a retried reconcile settles exactly once.
//
// Credits are integer units throughout; the spend window mutates only via an atomic `INSERT … ON
// CONFLICT DO UPDATE … RETURNING`, so concurrent reserves can't lose an increment.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  balance,
  debit,
  lockWallet,
  readDebit,
  returnDebit,
  spendableBalance,
} from "@caisson-sh/credits";
import {
  asCredits,
  ConflictError,
  parseStrict,
  strictObject,
} from "@caisson-sh/kernel";
import type { TenantExecutor } from "@caisson-sh/tenancy-rls";
import { estimateCost, estimateMessageSchema } from "./estimate.ts";
import type { EstimateMessage } from "./estimate.ts";
import {
  BUNDLED_PRICE_BOOK,
  computeCost,
  CREDIT_CONVERSION,
  resolvePriceEntry,
  usageSchema,
} from "./token-rates.ts";
import type { CreditConversion, PriceBook, Usage } from "./token-rates.ts";
import { assertBreakerClosed, tripBreaker } from "./breaker.ts";
import { DEFAULT_SCOPE } from "./contracts.ts";
import {
  SPEND_POLICY_TABLE,
  TENANT_SPEND_WINDOW_TABLE,
  USAGE_EVENT_TABLE,
} from "./schema.ts";

/** The registered feature tag every meter ledger event carries. */
const INFERENCE_FEATURE = "inference_call";

/** The meter always tracks running spend in CREDIT units (integer money). */
const SPEND_UNIT = "credits";

/** A cap may also be set in provider cost. That spend is tracked only while such a cap exists. */
const MONEY_UNIT = "micro_usd";
type SpendUnit = typeof SPEND_UNIT | typeof MONEY_UNIT;

/** The window-granularity fallback when no policy declares one. */
const DEFAULT_GRANULARITY = "month";

/** Developer-supplied config (a `forge.config` block); all fields default. */
export interface MeterConfig {
  /** Override the bundled price book (validate with `parsePriceBook` at the edge). */
  priceBook?: PriceBook;
  /** Override the credit denomination. */
  conversion?: CreditConversion;
  /** The aggregation scope a cap/breaker/window key on. Default `"account"`. */
  scope?: string;
  /** Injectable clock for the window-key bucket (determinism in tests). Default `new Date()`. */
  now?: Date;
}

export interface ReserveInput {
  accountId: string;
  /** The gateway's per-call correlation id; the idempotency anchor for both legs. */
  callId: string;
  provider: string;
  model: string;
  lane: string;
  messages: EstimateMessage[];
  maxOutputTokens?: number;
  /**
   * The lane's key source. `"tenant"` (BYOK) debits $0 from the wallet — the caller supplied their
   * own provider key — while internal metering (spend window + caps) still runs. Omitted/`"env"` is
   * the platform key: billed as usual.
   */
  keySource?: "env" | "tenant";
  config?: MeterConfig;
}

export interface ReserveResult {
  /**
   * Integer credits held for the call (feed this back to `reconcile`). On a repeat this is what the
   * first `reserve` took, whatever the repeat would estimate.
   */
  reservedCredits: number;
  /** Wallet balance after the reservation. */
  balance: number;
  /** Running spend in the current window (credits) after this reserve. */
  spent: number;
  /** A soft cap was reached — a warning signal, not a block. */
  softExceeded: boolean;
  /** This reserve crossed the hard cap and tripped the breaker (the NEXT reserve 402s). */
  breakerTripped: boolean;
  /** True when this was an idempotent replay of an already-applied reservation. */
  idempotent: boolean;
  /**
   * True when this `callId` was settled before. Nothing is held and `reconcile` will charge nothing more:
   * do not call the provider, take a new `callId`. If it was settled without a charge, for example after a
   * failed call, `reserve` throws `ConflictError` instead.
   */
  settled: boolean;
  /**
   * The spend-window bucket this reserve accounted into — thread it back into `reconcile()` so a
   * call straddling a day/month boundary trues its delta into the SAME bucket it reserved against.
   */
  windowKey: string;
}

export interface ReconcileInput {
  accountId: string;
  callId: string;
  provider: string;
  model: string;
  lane: string;
  /**
   * What `reserve()` returned. The baseline the actual is trued against is the hold in the ledger; this
   * value counts only for a call on the customer's own key, where nothing is held.
   */
  reservedCredits: number;
  /** The provider's actual usage (the estimate tokens when the provider reported none). */
  usage: Usage;
  /**
   * False when the provider completed the call but reported NO usage. Settle at the reserved
   * estimate (delta 0 — never refund a real completed call to zero) rather than trueing down.
   * Defaults to true.
   */
  usageReported?: boolean;
  /**
   * The reserve leg's spend-window bucket (`ReserveResult.windowKey`). When set, `reconcile()`
   * trues the delta into THIS bucket instead of recomputing one from a fresh clock — so a boundary-
   * straddling call can't misattribute its delta to the next day/month.
   */
  windowKey?: string;
  /** The lane's key source; `"tenant"` (BYOK) makes no wallet movement at reconcile. */
  keySource?: "env" | "tenant";
  /** The prompt_registry version that produced the call (the version→usage link); null for ad-hoc. */
  promptVersionId?: string | null;
  config?: MeterConfig;
}

export interface ReconcileResult {
  /** Integer credits the actual usage costs. */
  actualCredits: number;
  /** The actual integer micro-USD cost (recorded on the usage_event). */
  costMicroUsd: number;
  /** Signed actual − reserved (negative = over-reserved). */
  deltaCredits: number;
  /** Credits refunded to the wallet (a `feature_grant`). */
  refundedCredits: number;
  /** Credits charged as a shortfall (a `feature_debit`). */
  chargedCredits: number;
  /**
   * Credits of the actual cost that the wallet could not cover. More than 0 only when `reserve` ran in
   * the same transaction; otherwise a wallet that is too low throws `InsufficientCreditsError`.
   */
  unpaidCredits: number;
  /** Wallet balance after settlement. */
  balance: number;
  /** Running spend in the current window (credits) after reconcile. */
  spent: number;
  softExceeded: boolean;
  breakerTripped: boolean;
  /** True when the call was already reconciled — settled once, no double charge. */
  idempotent: boolean;
}

/** The ledger key of a call's hold. */
const reserveKey = (callId: string): string => `${callId}:reserve`;

interface ResolvedConfig {
  priceBook: PriceBook;
  conversion: CreditConversion;
  scope: string;
  now: Date;
}

interface PolicyRow {
  soft_limit: number | null;
  hard_limit: number | null;
  window_granularity: string;
}

const reserveCoreSchema = strictObject({
  accountId: z.string().min(1),
  callId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  lane: z.string().min(1),
  messages: z.array(estimateMessageSchema),
  // 0 is legal: a non-generating action (a tool step) reserves with empty messages +
  // maxOutputTokens 0 — a zero-credit reservation that still runs the breaker/caps gate up front.
  maxOutputTokens: z.number().int().nonnegative().optional(),
  keySource: z.enum(["env", "tenant"]).optional(),
});

const reconcileCoreSchema = strictObject({
  accountId: z.string().min(1),
  callId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  lane: z.string().min(1),
  reservedCredits: z.number().int().nonnegative(),
  usage: usageSchema,
  usageReported: z.boolean().optional(),
  windowKey: z.string().min(1).optional(),
  keySource: z.enum(["env", "tenant"]).optional(),
  promptVersionId: z.string().min(1).nullable().optional(),
});

function resolveConfig(config: MeterConfig | undefined): ResolvedConfig {
  return {
    priceBook: config?.priceBook ?? BUNDLED_PRICE_BOOK,
    conversion: config?.conversion ?? CREDIT_CONVERSION,
    scope: config?.scope ?? DEFAULT_SCOPE,
    now: config?.now ?? new Date(),
  };
}

/** Bucket the running spend window by the policy granularity (UTC, deterministic given `now`). */
function windowKey(granularity: string, now: Date): string {
  const iso = now.toISOString();
  if (granularity === "day") return iso.slice(0, 10);
  if (granularity === "month") return iso.slice(0, 7);
  return "all";
}

/**
 * The bucket of the money cap for a call whose credits go into `callKey`. That bucket was fixed when the
 * hold was made and says the day or the month, so it decides wherever it is exact enough. Only a daily
 * money cap next to a monthly or endless credit window needs `at`, the time of the hold.
 */
function moneyWindowKey(
  granularity: string,
  callKey: string,
  at: Date,
): string {
  const own = windowKey(granularity, at);
  if (own === "all" || callKey === "all") return own;
  return callKey.length >= own.length ? callKey.slice(0, own.length) : own;
}

async function loadPolicy(
  tx: TenantExecutor,
  accountId: string,
  scope: string,
  unit: SpendUnit,
): Promise<PolicyRow | null> {
  const r = await tx.query<PolicyRow>(
    `SELECT soft_limit, hard_limit, window_granularity FROM ${SPEND_POLICY_TABLE}
       WHERE account_id = $1 AND scope = $2 AND unit = $3`,
    [accountId, scope, unit],
  );
  return r.rows[0] ?? null;
}

/**
 * Atomic running-spend mutation, returning the new total. A non-negative `amount` upserts (the window
 * row may not exist yet — the reservation creates it). A negative `amount` (a reconcile refund) is a
 * plain UPDATE on the row the reservation already created: `ON CONFLICT` only arbitrates UNIQUE
 * violations, so a negative VALUES tuple would trip the `spent >= 0` CHECK during the insert attempt
 * BEFORE the conflict resolves — the UPDATE instead evaluates the CHECK on the resulting (>= 0) row.
 *
 * The total stays inside the column: at the top it stops at the largest integer (a cap can be no
 * higher), and a refund that belongs to an earlier window stops at 0. An error here would leave the
 * call's hold in place.
 */
async function bumpSpend(
  tx: TenantExecutor,
  accountId: string,
  scope: string,
  unit: SpendUnit,
  key: string,
  amount: number,
): Promise<number> {
  if (amount >= 0) {
    const r = await tx.query<{ spent: number }>(
      `INSERT INTO ${TENANT_SPEND_WINDOW_TABLE} (account_id, scope, unit, window_key, spent)
         VALUES ($1, $2, $3, $4, LEAST($5::bigint, 2147483647)::int)
       ON CONFLICT (account_id, scope, unit, window_key)
         DO UPDATE SET spent = LEAST(
                         ${TENANT_SPEND_WINDOW_TABLE}.spent::bigint + EXCLUDED.spent, 2147483647
                       )::int,
                       updated_at = now()
         RETURNING spent`,
      [accountId, scope, unit, key, amount],
    );
    return r.rows[0]?.spent ?? amount;
  }
  const r = await tx.query<{ spent: number }>(
    `UPDATE ${TENANT_SPEND_WINDOW_TABLE} SET spent = GREATEST(0, spent + $5::int), updated_at = now()
       WHERE account_id = $1 AND scope = $2 AND unit = $3 AND window_key = $4
       RETURNING spent`,
    [accountId, scope, unit, key, amount],
  );
  return r.rows[0]?.spent ?? 0;
}

/** What the call was settled at (its `usage_event`, written once), or null while it is not settled. */
async function readSettledCredits(
  tx: TenantExecutor,
  accountId: string,
  callId: string,
): Promise<number | null> {
  const r = await tx.query<{ credits: number }>(
    `SELECT credits FROM ${USAGE_EVENT_TABLE} WHERE account_id = $1 AND call_id = $2`,
    [accountId, callId],
  );
  return r.rows[0]?.credits ?? null;
}

async function readSpend(
  tx: TenantExecutor,
  accountId: string,
  scope: string,
  key: string,
): Promise<number> {
  const r = await tx.query<{ spent: number }>(
    `SELECT spent FROM ${TENANT_SPEND_WINDOW_TABLE}
       WHERE account_id = $1 AND scope = $2 AND unit = $3 AND window_key = $4`,
    [accountId, scope, SPEND_UNIT, key],
  );
  return r.rows[0]?.spent ?? 0;
}

/** Evaluate caps against a new running total: a crossed hard cap trips the breaker. */
async function evaluateCaps(
  tx: TenantExecutor,
  accountId: string,
  scope: string,
  newSpent: number,
  policy: PolicyRow | null,
): Promise<{ softExceeded: boolean; breakerTripped: boolean }> {
  if (policy === null) return { softExceeded: false, breakerTripped: false };
  let breakerTripped = false;
  if (policy.hard_limit !== null && newSpent >= policy.hard_limit) {
    await tripBreaker(tx, accountId, scope, "hard spend cap reached");
    breakerTripped = true;
  }
  const softExceeded =
    policy.soft_limit !== null && newSpent >= policy.soft_limit;
  return { softExceeded, breakerTripped };
}

/** Count provider cost against the account's cap in money, if it has one. */
async function applyMoneyCap(
  tx: TenantExecutor,
  accountId: string,
  scope: string,
  callKey: string,
  at: Date,
  microUsd: number,
): Promise<{ softExceeded: boolean; breakerTripped: boolean }> {
  const policy = await loadPolicy(tx, accountId, scope, MONEY_UNIT);
  if (policy === null) return { softExceeded: false, breakerTripped: false };
  const key = moneyWindowKey(policy.window_granularity, callKey, at);
  const spent = await bumpSpend(
    tx,
    accountId,
    scope,
    MONEY_UNIT,
    key,
    microUsd,
  );
  return evaluateCaps(tx, accountId, scope, spent, policy);
}

/**
 * Reserve credits for a metered call BEFORE the provider is invoked. Throws `SpendCapError` (402)
 * when the breaker is open, `InsufficientCreditsError` (402) when the wallet is short and
 * `ConflictError` (409) when the call's hold was already given back — in each case nothing is written
 * (the surrounding `withTenant` transaction rolls back). Run inside `withTenant(accountId)`.
 *
 * A caller wanting to catch near-duplicate prompts (not just literal `callId` retries) should call
 * `checkDedupGate()` from `./dedup.ts` BEFORE this — it detects, it does not enforce.
 */
export async function reserve(
  tx: TenantExecutor,
  input: ReserveInput,
): Promise<ReserveResult> {
  const core = parseStrict(reserveCoreSchema, {
    accountId: input.accountId,
    callId: input.callId,
    provider: input.provider,
    model: input.model,
    lane: input.lane,
    messages: input.messages,
    ...(input.maxOutputTokens !== undefined
      ? { maxOutputTokens: input.maxOutputTokens }
      : {}),
    ...(input.keySource !== undefined ? { keySource: input.keySource } : {}),
  });
  const cfg = resolveConfig(input.config);
  // BYOK: the caller brought their own provider key, so a metered action debits $0. Internal
  // metering (the spend window + caps) still runs — but for BYOK it accrues at RECONCILE (to the
  // actual), not here: a BYOK reserve has no wallet-debit to anchor idempotency on, so pre-counting
  // it would double-count the window on a same-callId retry. Keeping it out until reconcile makes
  // the reserve a no-op (retry-safe) while the usage_event UNIQUE keeps the reconcile accrual
  // idempotent.
  const billable = core.keySource !== "tenant";

  // Reserves of one account go one after the other. Checked before this lock, the breaker would still
  // look closed to every call that waits here while another one reaches the cap and trips it.
  if (billable) await lockWallet(tx, core.accountId);
  // Breaker is checked BEFORE every reserve: open → 402, no provider spend.
  await assertBreakerClosed(tx, core.accountId, cfg.scope);

  const entry = resolvePriceEntry(cfg.priceBook, core.provider, core.model);
  const est = estimateCost(
    core.messages,
    entry,
    cfg.conversion,
    core.maxOutputTokens,
  );
  let reservedCredits: number = est.credits;
  const takesHold = billable && est.credits > 0;
  const settledCredits = await readSettledCredits(
    tx,
    core.accountId,
    core.callId,
  );
  const settled = settledCredits !== null;
  // The id was settled at nothing: the call failed and its hold was given back, or it held nothing. It can
  // never be charged again, so whatever the provider does now would be free and unrecorded.
  if (takesHold && settledCredits === 0) {
    throw new ConflictError(
      "callId was already settled without a charge: use a new callId for every try",
      { callId: core.callId },
    );
  }
  let walletBalance: number;
  let idempotent: boolean;
  if (takesHold && !settled) {
    // Debit-before-spend: a short wallet throws 402 and rolls everything back. The estimate's
    // rounding provenance (raw micro-USD, mode "up") persists on the ledger row.
    const res = await debit(tx, {
      accountId: core.accountId,
      amount: est.credits,
      eventType: "feature_debit",
      feature: INFERENCE_FEATURE,
      idempotencyKey: reserveKey(core.callId),
      rounding: est.roundingCredits,
    });
    walletBalance = res.balance;
    idempotent = res.idempotent;
  } else {
    // Nothing to hold: a BYOK lane bills $0, and a zero-credit estimate holds nothing either way. A
    // settled id must not hold either: reconcile settles once, so the hold would never come back.
    walletBalance = await balance(tx, core.accountId);
    idempotent = false;
  }
  if (takesHold && (idempotent || settled)) {
    // A repeat reports what the first reserve took, not what this one would.
    const hold = await readDebit(tx, core.accountId, reserveKey(core.callId));
    reservedCredits = hold?.amount ?? 0;
    idempotent = hold !== null;
  }

  const policy = await loadPolicy(tx, core.accountId, cfg.scope, SPEND_UNIT);
  const key = windowKey(
    policy?.window_granularity ?? DEFAULT_GRANULARITY,
    cfg.now,
  );

  // Only a FRESH billable reservation pre-counts its estimate into the window (reserving headroom so
  // concurrent calls can't all slip under the cap). A replay, a zero estimate, or a BYOK lane moves
  // nothing here — BYOK accrues the full actual at reconcile instead.
  // BYOK caps therefore settle post-call; a concurrent BYOK burst can momentarily exceed the
  // cap before the first reconcile trips the breaker — acceptable (no wallet at risk). Pre-count BYOK
  // only if a reservation-marker table is added to anchor its reserve idempotency.
  if (idempotent || settled || !takesHold) {
    return {
      reservedCredits,
      balance: walletBalance,
      spent: await readSpend(tx, core.accountId, cfg.scope, key),
      softExceeded: false,
      breakerTripped: false,
      idempotent,
      settled,
      windowKey: key,
    };
  }

  const spent = await bumpSpend(
    tx,
    core.accountId,
    cfg.scope,
    SPEND_UNIT,
    key,
    reservedCredits,
  );
  const caps = await evaluateCaps(tx, core.accountId, cfg.scope, spent, policy);
  const money = await applyMoneyCap(
    tx,
    core.accountId,
    cfg.scope,
    key,
    cfg.now,
    est.costMicroUsd,
  );
  return {
    reservedCredits,
    balance: walletBalance,
    spent,
    softExceeded: caps.softExceeded || money.softExceeded,
    breakerTripped: caps.breakerTripped || money.breakerTripped,
    idempotent: false,
    settled,
    windowKey: key,
  };
}

/**
 * Reconcile a metered call to its ACTUAL usage. Records the append-only `usage_event`, refunds an
 * over-reservation (`feature_grant`) or charges a shortfall (`feature_debit`), and trues the spend
 * window to actuals. Idempotent on `(account, call_id)` — a retry settles exactly once. Run inside
 * `withTenant(accountId)`, best in another transaction than `reserve`: then the hold is safe before the
 * provider is called, and the wallet is not locked meanwhile. There, a wallet that cannot cover the
 * shortfall throws `InsufficientCreditsError` and the hold stays, to be settled after a top-up.
 */
export async function reconcile(
  tx: TenantExecutor,
  input: ReconcileInput,
): Promise<ReconcileResult> {
  const core = parseStrict(reconcileCoreSchema, {
    accountId: input.accountId,
    callId: input.callId,
    provider: input.provider,
    model: input.model,
    lane: input.lane,
    reservedCredits: input.reservedCredits,
    usage: input.usage,
    ...(input.usageReported !== undefined
      ? { usageReported: input.usageReported }
      : {}),
    ...(input.windowKey !== undefined ? { windowKey: input.windowKey } : {}),
    ...(input.keySource !== undefined ? { keySource: input.keySource } : {}),
    ...(input.promptVersionId !== undefined
      ? { promptVersionId: input.promptVersionId }
      : {}),
  });
  const cfg = resolveConfig(input.config);
  // BYOK makes no wallet movement; the usage_event + window/cap below still run.
  const billable = core.keySource !== "tenant";
  const usageReported = core.usageReported ?? true;

  const entry = resolvePriceEntry(cfg.priceBook, core.provider, core.model);
  const actual = computeCost(core.usage, entry, cfg.conversion);
  // The hold is what the ledger says was taken, not what the caller says: a caller that passes more
  // would be given credits it never paid.
  const hold = billable
    ? await readDebit(tx, core.accountId, reserveKey(core.callId))
    : null;
  const reservedCredits = billable ? (hold?.amount ?? 0) : core.reservedCredits;
  // A provider that completed the call but reported no usage settles at the RESERVED estimate
  // (delta 0 — no refund of a real completed call) while still recording the estimate token counts.
  const settledCredits = usageReported ? actual.credits : reservedCredits;
  const policy = await loadPolicy(tx, core.accountId, cfg.scope, SPEND_UNIT);
  // Reuse the reserve leg's bucket when threaded in (never recompute from a fresh clock) so a call
  // straddling a day/month boundary trues its delta into the SAME bucket it reserved against.
  const key =
    core.windowKey ??
    windowKey(policy?.window_granularity ?? DEFAULT_GRANULARITY, cfg.now);

  const delta = settledCredits - reservedCredits;
  // With the hold in this same transaction, a 402 here would undo the hold as well: the provider has
  // answered, and the call would be free with no trace. So the wallet pays what it has, and the rest is
  // reported. The hold already locks the wallet row, so nobody else can spend it in between.
  const unpaidCredits =
    hold?.uncommitted === true && delta > 0
      ? Math.max(0, delta - (await spendableBalance(tx, core.accountId)))
      : 0;

  // The append-only usage_event UNIQUE (account, call_id) is the reconcile idempotency anchor.
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO ${USAGE_EVENT_TABLE}
       (id, account_id, call_id, prompt_version_id, lane, provider, model,
        input_tokens, output_tokens, cached_input_tokens, cost_micro_usd, credits)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (account_id, call_id) DO NOTHING
     RETURNING id`,
    [
      randomUUID(),
      core.accountId,
      core.callId,
      core.promptVersionId ?? null,
      core.lane,
      core.provider,
      core.model,
      core.usage.inputTokens,
      core.usage.outputTokens,
      core.usage.cachedInputTokens,
      actual.costMicroUsd,
      settledCredits - unpaidCredits,
    ],
  );

  // Already reconciled → settle once: no second charge, no second window move.
  if (ins.rows.length === 0) {
    return {
      actualCredits: settledCredits,
      costMicroUsd: actual.costMicroUsd,
      deltaCredits: 0,
      refundedCredits: 0,
      chargedCredits: 0,
      unpaidCredits: 0,
      balance: await balance(tx, core.accountId),
      spent: await readSpend(tx, core.accountId, cfg.scope, key),
      softExceeded: false,
      breakerTripped: false,
      idempotent: true,
    };
  }

  let walletBalance = await balance(tx, core.accountId);
  let refundedCredits = 0;
  let chargedCredits = 0;
  // Either settlement row carries the ACTUAL cost's rounding provenance: the row's amount is the
  // signed delta, while {raw, mode, result} document the ceil that produced the actual charge.
  if (billable && delta > unpaidCredits) {
    chargedCredits = delta - unpaidCredits;
    const res = await debit(tx, {
      accountId: core.accountId,
      amount: asCredits(chargedCredits),
      eventType: "feature_debit",
      feature: INFERENCE_FEATURE,
      idempotencyKey: `${core.callId}:reconcile`,
      rounding: actual.roundingCredits,
    });
    walletBalance = res.balance;
  } else if (billable && delta < 0) {
    // Not a new grant: the credits keep the expiry they had when the hold took them.
    const res = await returnDebit(tx, {
      accountId: core.accountId,
      debitKey: reserveKey(core.callId),
      amount: asCredits(-delta),
      idempotencyKey: `${core.callId}:reconcile`,
      rounding: actual.roundingCredits,
    });
    walletBalance = res.balance;
    refundedCredits = res.returned;
  }
  // delta === 0 (or a BYOK lane): no credit row moves — the wallet stays put.

  // Move the window to reflect ACTUAL spend. A billable reserve already pre-counted the estimate, so
  // reconcile applies just the delta; a BYOK reserve counted nothing, so reconcile accrues the FULL
  // actual here. Either way the usage_event UNIQUE above makes this move idempotent on retry.
  const windowMove = billable ? delta : settledCredits;
  const spent =
    windowMove !== 0
      ? await bumpSpend(
          tx,
          core.accountId,
          cfg.scope,
          SPEND_UNIT,
          key,
          windowMove,
        )
      : await readSpend(tx, core.accountId, cfg.scope, key);
  const caps = await evaluateCaps(tx, core.accountId, cfg.scope, spent, policy);
  // The same move in provider cost. The hold's cost is the value its credits were rounded from, and it
  // was counted in the window the hold was made in.
  const money = await applyMoneyCap(
    tx,
    core.accountId,
    cfg.scope,
    key,
    hold?.at ?? cfg.now,
    hold !== null && !usageReported
      ? 0
      : actual.costMicroUsd - (hold?.roundingRaw ?? 0),
  );

  return {
    actualCredits: settledCredits,
    costMicroUsd: actual.costMicroUsd,
    deltaCredits: delta,
    refundedCredits,
    chargedCredits,
    unpaidCredits,
    balance: walletBalance,
    spent,
    softExceeded: caps.softExceeded || money.softExceeded,
    breakerTripped: caps.breakerTripped || money.breakerTripped,
    idempotent: false,
  };
}
