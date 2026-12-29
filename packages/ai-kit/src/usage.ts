import {
  BUNDLED_PRICE_BOOK,
  CREDIT_CONVERSION,
  USAGE_EVENT_TABLE,
  computeCost,
  estimateTokens,
  reconcile,
  reserve,
  resolvePriceEntry,
} from "@caisson-sh/ai-meter";
import type {
  MeterConfig,
  ReconcileInput,
  ReconcileResult,
  ReserveInput,
  ReserveResult,
  Usage,
} from "@caisson-sh/ai-meter";
import {
  CaissonError,
  ConflictError,
  InsufficientCreditsError,
} from "@caisson-sh/kernel";
import {
  withTenant,
  type TenantExecutor,
  type Transactor,
} from "@caisson-sh/tenancy-rls";

/** SDK-independent projection of the language usage fields Caisson bills. */
export interface LanguageUsageLike {
  readonly inputTokens?: number | undefined;
  readonly outputTokens?: number | undefined;
  /** Legacy checkpoint field retained only to prove migration compatibility. */
  readonly cachedInputTokens?: number | undefined;
  /** AI SDK v7 cache-read field. */
  readonly inputTokenDetails?:
    | {
        readonly cacheReadTokens?: number | undefined;
      }
    | undefined;
}

/** SDK-independent projection of embedding usage. */
export interface EmbeddingUsageLike {
  readonly tokens?: number | undefined;
}

// `usage_event` stores token totals, cost, and credits in PostgreSQL `integer` columns. Values
// outside this range are not authoritative provider usage: treating them as reported would either
// under-bill (invalid → 0) or make reconciliation fail after the reservation has already been taken.
const MAX_POSTGRES_INTEGER = 2_147_483_647;

function isLedgerInteger(value: number): boolean {
  return (
    Number.isSafeInteger(value) && value >= 0 && value <= MAX_POSTGRES_INTEGER
  );
}

function reportedTokenCount(value: number): number | null {
  return isLedgerInteger(value) ? value : null;
}

function cacheReadTokenCount(
  value: number | undefined,
  inputTokens: number,
): number {
  if (value === undefined) return 0;
  const normalized = reportedTokenCount(value);
  return normalized !== null && normalized <= inputTokens ? normalized : 0;
}

/**
 * Normalize language usage into Caisson's integer meter shape. A provider that omits both primary
 * token counts remains distinct from one that explicitly reports zero, because completed calls
 * with unreported usage settle at their reservation instead of receiving a silent full refund.
 */
export function normalizeLanguageUsage(usage: LanguageUsageLike): Usage | null {
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) {
    return null;
  }

  const inputTokens = reportedTokenCount(usage.inputTokens);
  const outputTokens = reportedTokenCount(usage.outputTokens);
  if (inputTokens === null || outputTokens === null) return null;

  const cacheReadTokens = cacheReadTokenCount(
    usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens,
    inputTokens,
  );

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: cacheReadTokens,
  };
}

/** Normalize embedding usage as input-only billing, falling back when usage is missing/malformed. */
export function normalizeEmbeddingUsage(
  usage: EmbeddingUsageLike,
  values: readonly string[],
): Usage {
  const reported =
    usage.tokens === undefined ? null : reportedTokenCount(usage.tokens);
  const inputTokens =
    reported ?? values.reduce((sum, value) => sum + estimateTokens(value), 0);

  return { inputTokens, outputTokens: 0, cachedInputTokens: 0 };
}

export interface UsageLedgerCost {
  readonly costMicroUsd: number;
  readonly credits: number;
}

function computeUsageLedgerCost(
  usage: Usage,
  provider: string,
  model: string,
  meter?: MeterConfig,
): UsageLedgerCost | null {
  if (
    !isLedgerInteger(usage.inputTokens) ||
    !isLedgerInteger(usage.outputTokens) ||
    !isLedgerInteger(usage.cachedInputTokens)
  ) {
    return null;
  }

  const entry = resolvePriceEntry(
    meter?.priceBook ?? BUNDLED_PRICE_BOOK,
    provider,
    model,
  );
  const cost = computeCost(
    usage,
    entry,
    meter?.conversion ?? CREDIT_CONVERSION,
  );
  return isLedgerInteger(cost.costMicroUsd) && isLedgerInteger(cost.credits)
    ? { costMicroUsd: cost.costMicroUsd, credits: cost.credits }
    : null;
}

/** Return the persistable derived money values, or null for malformed/ledger-unsafe usage. */
export function usageLedgerCost(
  usage: Usage,
  provider: string,
  model: string,
  meter?: MeterConfig,
): UsageLedgerCost | null {
  try {
    return computeUsageLedgerCost(usage, provider, model, meter);
  } catch {
    return null;
  }
}

/** Whether every integer derived from a usage report fits the current PostgreSQL usage ledger. */
export function canPersistUsage(
  usage: Usage,
  provider: string,
  model: string,
  meter?: MeterConfig,
): boolean {
  return usageLedgerCost(usage, provider, model, meter) !== null;
}

/** Fail before reserve/provider execution when even the reservation estimate cannot be persisted. */
export function assertUsageFitsLedger(
  usage: Usage,
  provider: string,
  model: string,
  meter?: MeterConfig,
): void {
  if (computeUsageLedgerCost(usage, provider, model, meter) === null) {
    throw new RangeError(
      "usage estimate cannot be represented by the PostgreSQL integer ledger",
    );
  }
}

/**
 * Reserve credits for a provider call attempt. Fail-closed on already-settled `callId`s (whether
 * detected via `usage_event` or `ai-meter`'s `reserved.settled === true`), throwing `ConflictError`
 * BEFORE any provider call runs so a reused settled `callId` can never trigger free inference.
 * An open hold left by a process crash between `reserve()` and `reconcile()` (`idempotent: true`
 * with no settlement row and `settled !== true`) is allowed to proceed so the caller can complete
 * the call and settle the held credits instead of losing them.
 */
export async function reserveFresh(
  tx: TenantExecutor,
  input: ReserveInput,
): Promise<ReserveResult> {
  const existing = await tx.query<{ id: string }>(
    `SELECT id FROM ${USAGE_EVENT_TABLE} WHERE account_id = $1 AND call_id = $2 LIMIT 1`,
    [input.accountId, input.callId],
  );
  if (existing.rows.length > 0) {
    throw new ConflictError(
      "callId has already been settled — supply a fresh callId for each provider call",
      { callId: input.callId },
    );
  }
  const reserved = await reserve(tx, input);
  const isSettled =
    "settled" in reserved &&
    (reserved as { readonly settled?: boolean }).settled === true;
  if (isSettled) {
    throw new ConflictError(
      "callId has already been settled — supply a fresh callId for each provider call",
      { callId: input.callId },
    );
  }
  return reserved;
}

/**
 * A reconcile that debits ABOVE the reservation (a positive delta) but hits a short wallet.
 * `reconcile()`'s `usage_event` insert and the shortfall debit share ONE transaction, so a short
 * wallet rolls the whole leg back while `reserve()`'s up-front debit still holds `reservedCredits`.
 * Classifying it distinctly lets a sweep retry `reconcile()` under the same `callId` once topped up.
 */
export class OrphanedReservationError extends CaissonError {
  readonly code = "orphaned_reservation";
  readonly httpStatus = 402;
  constructor(callId: string, reservedCredits: number, cause: unknown) {
    super(
      `reconcile failed above the reservation — orphaned hold pending sweep (call ${callId})`,
      {
        callId,
        reservedCredits,
        cause: cause instanceof Error ? cause.message : String(cause),
      },
    );
  }
}

/**
 * Reconcile inside its own `withTenant` scope, reclassifying a shortfall-on-reconcile
 * `InsufficientCreditsError` as {@link OrphanedReservationError}. Shared by `infer()`,
 * `inferStream()`, `embed()`, and `embedMany()`.
 */
export async function reconcileOrOrphan(
  tx: Transactor,
  accountId: string,
  input: ReconcileInput,
): Promise<ReconcileResult> {
  try {
    return await withTenant(tx, accountId, (t) => reconcile(t, input));
  } catch (err) {
    if (err instanceof InsufficientCreditsError) {
      throw new OrphanedReservationError(
        input.callId,
        input.reservedCredits,
        err,
      );
    }
    throw err;
  }
}
