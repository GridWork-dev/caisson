// src/decisions.ts — the pure half of the access-review campaign kernel: the chain record kinds,
// the decision vocabulary, the flag-never-guess decision fold, and the close guard. Everything here
// operates on values the caller already holds — no db, no chain I/O, no clock.
//
// BROWSER-SAFE BY CONSTRUCTION, and load-bearing for it: this module's ONLY non-relative edge is
// `@caisson-sh/kernel` (whose `.` barrel is proven builtin-free by kernel's own browser-safety
// test). No node builtin, no @caisson-sh/tenancy-rls, no @caisson-sh/jobs — those stay in campaign.ts
// and schedule.ts, which import FROM here and never the reverse. apps/site's risk/poke suite
// walks its client graph through this file and pins that property; adding a tainted import here
// fails that walk loudly. Note the kernel import is a MIXED value import (the type names ride an
// inline `type` modifier), so the browser-safety claim does not depend on type-erasure reasoning.
import {
  ConflictError,
  type AuditChainEntry,
  type JsonValue,
} from "@caisson-sh/kernel";

/** The two decisions a reviewer may record. "Unresolved" is never a decision value — it is the
 *  ABSENCE of one, computed by `scanCampaignDecisions`, never chosen by a reviewer or a caller
 *  (flag-never-guess: an undecided reviewee is reported, never inferred as approved). */
export const REVIEW_DECISIONS = ["approve", "revoke"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/** Chain-payload discriminators — mirrors the impersonation module's own dual-record kinds. */
export const CAMPAIGN_OPENED_RECORD = "access-review.campaign.opened";
export const CAMPAIGN_DECISION_RECORD = "access-review.decision";
export const CAMPAIGN_CLOSED_RECORD = "access-review.campaign.closed";

/** One reviewee's latest recorded decision, plus the roster's still-undecided members and any
 *  ignored late / wrong-reviewer entries surfaced for audit visibility. */
export interface CampaignDecisionScan {
  readonly decisions: ReadonlyMap<string, ReviewDecision>;
  readonly unresolved: readonly string[];
  /** Decision entries for this campaign that appeared AFTER the first close record — reported,
   *  never applied to `decisions`. */
  readonly lateEntries: readonly AuditChainEntry[];
  /** Decision entries for this campaign whose `reviewerId` did not match the campaign's assigned
   *  reviewer — ignored and reported for audit visibility. */
  readonly ignoredReviewerEntries: readonly AuditChainEntry[];
}

export interface ScanCampaignDecisionsOptions {
  /** Expected campaign reviewer id. When omitted, `scanCampaignDecisions` derives it from the
   *  campaign's `access-review.campaign.opened` entry on the chain if present. */
  readonly reviewerId?: string;
}

/** Parsed close record from a loaded audit chain. */
export interface CampaignCloseRecord {
  readonly seq: number;
  readonly closedAt: string | null;
  readonly unresolved: readonly string[] | null;
}

function asRecord(
  payload: JsonValue,
): { readonly [key: string]: JsonValue } | null {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return null;
  }
  return payload as { readonly [key: string]: JsonValue };
}

/** Reads one chain entry as a decision record for `campaignId`, or `null` if it isn't one — a
 *  plain runtime check (no fancy type predicate), matching the impersonation module's
 *  `isDualRecord` style. */
function decisionFromEntry(
  entry: AuditChainEntry,
  campaignId: string,
): {
  revieweeId: string;
  decision: ReviewDecision;
  reviewerId: string | null;
} | null {
  const record = asRecord(entry.payload);
  if (record === null) return null;
  if (
    record["kind"] !== CAMPAIGN_DECISION_RECORD ||
    record["campaignId"] !== campaignId
  ) {
    return null;
  }
  const revieweeId = record["revieweeId"];
  const decision = record["decision"];
  if (typeof revieweeId !== "string") return null;
  if (decision !== "approve" && decision !== "revoke") return null;
  const reviewerId =
    typeof record["reviewerId"] === "string" ? record["reviewerId"] : null;
  return { revieweeId, decision, reviewerId };
}

/** Locate the first `campaign.closed` record for `campaignId` in sequence order, or `null`. */
export function findCampaignCloseRecord(
  entries: readonly AuditChainEntry[],
  campaignId: string,
): CampaignCloseRecord | null {
  const bySeq = [...entries].sort((a, b) => a.seq - b.seq);
  for (const entry of bySeq) {
    const record = asRecord(entry.payload);
    if (
      record === null ||
      record["kind"] !== CAMPAIGN_CLOSED_RECORD ||
      record["campaignId"] !== campaignId
    ) {
      continue;
    }
    const closedAt =
      typeof record["closedAt"] === "string" ? record["closedAt"] : null;
    const rawUnresolved = record["unresolved"];
    const unresolved =
      Array.isArray(rawUnresolved) &&
      rawUnresolved.every((u) => typeof u === "string")
        ? (rawUnresolved as string[])
        : null;
    return { seq: entry.seq, closedAt, unresolved };
  }
  return null;
}

function openedReviewerFromEntries(
  bySeq: readonly AuditChainEntry[],
  campaignId: string,
): string | undefined {
  for (const entry of bySeq) {
    const record = asRecord(entry.payload);
    if (
      record === null ||
      record["kind"] !== CAMPAIGN_OPENED_RECORD ||
      record["campaignId"] !== campaignId
    ) {
      continue;
    }
    const reviewerId = record["reviewerId"];
    if (typeof reviewerId === "string" && reviewerId.length > 0) {
      return reviewerId;
    }
  }
  return undefined;
}

function isCloseRecord(entry: AuditChainEntry, campaignId: string): boolean {
  const record = asRecord(entry.payload);
  return (
    record !== null &&
    record["kind"] === CAMPAIGN_CLOSED_RECORD &&
    record["campaignId"] === campaignId
  );
}

/**
 * Scan a loaded chain for one campaign's decision trail: the LATEST valid decision per reviewee
 * BEFORE the campaign's first close record (later `seq` wins — a revised decision supersedes an
 * earlier one) and the roster members with no decision at all. Stops applying decisions at the
 * first `access-review.campaign.closed` record and ignores entries from other reviewers (when
 * `options.reviewerId` is provided or an `access-review.campaign.opened` record is on the chain).
 * Late entries and wrong-reviewer entries are reported in `lateEntries` / `ignoredReviewerEntries`
 * rather than throwing or being silently used. Pure — operates on entries the caller already
 * loaded, never fetches.
 */
export function scanCampaignDecisions(
  entries: readonly AuditChainEntry[],
  campaignId: string,
  reviewees: readonly string[],
  options?: ScanCampaignDecisionsOptions,
): CampaignDecisionScan {
  const decisions = new Map<string, ReviewDecision>();
  const lateEntries: AuditChainEntry[] = [];
  const ignoredReviewerEntries: AuditChainEntry[] = [];
  // "Latest wins" and close-boundary detection depend on seq-ascending iteration order — sort
  // defensively rather than trust the caller's ordering.
  const bySeq = [...entries].sort((a, b) => a.seq - b.seq);
  const expectedReviewerId =
    options?.reviewerId ?? openedReviewerFromEntries(bySeq, campaignId);

  let closed = false;
  for (const entry of bySeq) {
    if (isCloseRecord(entry, campaignId)) {
      closed = true;
      continue;
    }
    const decision = decisionFromEntry(entry, campaignId);
    if (decision === null) continue;
    if (closed) {
      lateEntries.push(entry);
      continue;
    }
    if (
      expectedReviewerId !== undefined &&
      decision.reviewerId !== expectedReviewerId
    ) {
      ignoredReviewerEntries.push(entry);
      continue;
    }
    decisions.set(decision.revieweeId, decision.decision);
  }
  const unresolved = reviewees.filter((r) => !decisions.has(r));
  return { decisions, unresolved, lateEntries, ignoredReviewerEntries };
}

/** The close guard's verdict: refused with the typed ConflictError `closeCampaign` throws, or
 *  closed with the reason and the unresolved roster reported as-is. */
export type CampaignCloseVerdict =
  | {
      readonly outcome: "closed";
      readonly reason: "completed" | "deadline";
      readonly unresolved: readonly string[];
    }
  | { readonly outcome: "refused"; readonly error: ConflictError };

/**
 * The EXTRACTED close guard from `closeCampaign` — not a second copy: `closeCampaign` calls this
 * and re-throws the refusal, so the message, details, class, and reason precedence ("completed"
 * wins over "deadline") stay single-sourced. Returned rather than thrown so a caller can render
 * both branches.
 */
export function evaluateCampaignClose(
  scan: Pick<CampaignDecisionScan, "decisions" | "unresolved">,
  campaignId: string,
  isDue: boolean,
): CampaignCloseVerdict {
  const isComplete = scan.unresolved.length === 0;
  if (!isComplete && !isDue) {
    return {
      outcome: "refused",
      error: new ConflictError(
        "access-review campaign is neither complete nor past its deadline",
        { campaignId },
      ),
    };
  }
  return {
    outcome: "closed",
    reason: isComplete ? "completed" : "deadline",
    unresolved: scan.unresolved,
  };
}
