// src/campaign.ts — the access-review campaign kernel.
//
// An AccessReviewCampaign is a mutable roster row (who's reviewing whom, by when) PLUS an
// immutable decision trail on the tenant's existing WORM audit chain (`@caisson-sh/audit-worm`, no
// new anchoring primitive) — the same split @caisson-sh/compliance's impersonation kernel uses
// (src/impersonation/session.ts): lifecycle state (open/closed) lives in Postgres because it is
// queried and mutated; the evidentiary record (which decision was recorded, in what order) lives
// ONLY on the chain, so a dropped or patched decision is tamper-evident, never a plain log row
// silently edited.
//
// Boundary discipline: this module depends on `CampaignChainStore`, a NARROW port structurally
// satisfied by the real `AuditChainStore` (`append` + `load`) — it never imports
// `@caisson-sh/audit-worm` itself, so a unit test can stub the chain with no DB/WORM store, exactly
// like `ImpersonationChainStore`. The integration test wires the real store.
//
// Flag-never-guess: `closeCampaign` NEVER marks an undecided reviewee as approved. It refuses to
// close before the deadline unless every reviewee has decided, and at close time every reviewee
// with no recorded decision lands in `unresolved` — visible, never silently resolved.
import { randomUUID } from "node:crypto";
import {
  AuthzError,
  ConflictError,
  InternalError,
  NotFoundError,
  ValidationError,
  parseStrict,
  type AuditChainEntry,
  type JsonValue,
} from "@caisson-sh/kernel";
import {
  withTenant,
  type TenantExecutor,
  type Transactor,
} from "@caisson-sh/tenancy-rls";
import {
  closeCampaignSchema,
  openCampaignSchema,
  recordDecisionSchema,
  type CloseCampaignInput,
  type OpenCampaignInput,
  type RecordDecisionInput,
} from "./schema.ts";
import {
  CAMPAIGN_CLOSED_RECORD,
  CAMPAIGN_DECISION_RECORD,
  CAMPAIGN_OPENED_RECORD,
  evaluateCampaignClose,
  findCampaignCloseRecord,
  scanCampaignDecisions,
} from "./decisions.ts";

/** The one seam this kernel needs from the audit chain — structurally satisfied by the real
 *  `AuditChainStore` (`append` + `load`). Kept as a port so this module and its unit tests never
 *  hard-bind the WORM store wiring. */
export interface CampaignChainStore {
  append(
    accountId: string,
    payload: JsonValue,
  ): Promise<{ readonly entry: AuditChainEntry }>;
  load(accountId: string): Promise<readonly AuditChainEntry[]>;
}

export interface CampaignDeps {
  /** The tenant DB (the same `Transactor` every compliance seam uses). */
  readonly db: Transactor;
  /** The tenant's audit chain — every decision lands here. */
  readonly chain: CampaignChainStore;
  /** Clock injected at the edge (determinism — tests). Default: wall clock. */
  readonly now?: () => Date;
  /** Campaign-id source injected at the edge. Default: `randomUUID`. */
  readonly newId?: () => string;
}

export interface AccessReviewCampaign {
  readonly id: string;
  readonly accountId: string;
  readonly reviewerId: string;
  readonly reviewees: readonly string[];
  readonly openedAt: Date;
  readonly deadlineAt: Date;
}

export interface ClosedAccessReviewCampaign extends AccessReviewCampaign {
  readonly closedAt: Date;
  /** Reviewees with no recorded decision at close time — NEVER treated as approved. */
  readonly unresolved: readonly string[];
}

function nowOf(deps: CampaignDeps): Date {
  return deps.now?.() ?? new Date();
}

function toDate(value: Date | string, column: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new InternalError(`access-review: invalid timestamp in ${column}`);
  }
  return date;
}

interface CampaignRow {
  id: string;
  account_id: string;
  reviewer_id: string;
  reviewees: string[];
  opened_at: Date | string;
  deadline_at: Date | string;
  closed_at: Date | string | null;
}

function toCampaign(row: CampaignRow): AccessReviewCampaign {
  return {
    id: row.id,
    accountId: row.account_id,
    reviewerId: row.reviewer_id,
    reviewees: row.reviewees,
    openedAt: toDate(row.opened_at, "opened_at"),
    deadlineAt: toDate(row.deadline_at, "deadline_at"),
  };
}

/** Normalizes the jsonb `reviewees` column to a real array. A `TenantExecutor` that decodes jsonb
 *  to a JSON string rather than a parsed value (a driver difference, not something this module
 *  controls) would otherwise degrade `row.reviewees.includes(...)` to SUBSTRING matching — a
 *  roster bypass, since `"user"` is a substring of `"user-1"`. Normalize once here, at the single
 *  choke point every caller reads the roster through; anything else fails closed, never guessed. */
function normalizeReviewees(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[];
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed as string[];
  }
  throw new InternalError(
    "access-review: reviewees column did not decode to an array",
  );
}

/** Loads one campaign row inside the caller's own tenant scope. Throws `NotFoundError` if absent
 *  — fail-closed, never treat a missing campaign as anything else. */
async function selectCampaignRow(
  tx: TenantExecutor,
  campaignId: string,
): Promise<CampaignRow> {
  const res = await tx.query<CampaignRow>(
    `SELECT id, account_id, reviewer_id, reviewees, opened_at, deadline_at, closed_at
       FROM access_review_campaign
      WHERE id = $1`,
    [campaignId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new NotFoundError("access-review campaign not found", {
      campaignId,
    });
  }
  return { ...row, reviewees: normalizeReviewees(row.reviewees) };
}

/**
 * Open a campaign: validate fail-closed, insert the roster row under the tenant's OWN scope, then
 * append the `campaign.opened` chain record. The chain append runs OUTSIDE the insert's
 * transaction (see `chain.append`'s own tenant scope), so a failure between the two surfaces to
 * the caller rather than silently dropping the evidentiary open record — the same torn-begin
 * posture the impersonation kernel documents.
 */
export async function openCampaign(
  deps: CampaignDeps,
  input: OpenCampaignInput,
): Promise<AccessReviewCampaign> {
  const parsed = parseStrict(openCampaignSchema, input);
  const openedAt = nowOf(deps);
  const deadlineAt = new Date(openedAt.getTime() + parsed.deadlineMs);
  const id = (deps.newId ?? randomUUID)();

  const campaign = await withTenant(deps.db, parsed.accountId, async (tx) => {
    const res = await tx.query<CampaignRow>(
      `INSERT INTO access_review_campaign
         (id, account_id, reviewer_id, reviewees, opened_at, deadline_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       RETURNING id, account_id, reviewer_id, reviewees, opened_at, deadline_at, closed_at`,
      [
        id,
        parsed.accountId,
        parsed.reviewerId,
        JSON.stringify(parsed.reviewees),
        openedAt.toISOString(),
        deadlineAt.toISOString(),
      ],
    );
    const row = res.rows[0];
    if (row === undefined) {
      throw new InternalError("access-review: insert returned no campaign row");
    }
    return toCampaign({
      ...row,
      reviewees: normalizeReviewees(row.reviewees),
    });
  });

  await deps.chain.append(campaign.accountId, {
    kind: CAMPAIGN_OPENED_RECORD,
    campaignId: campaign.id,
    reviewerId: campaign.reviewerId,
    reviewees: [...campaign.reviewees],
    openedAt: campaign.openedAt.toISOString(),
    deadlineAt: campaign.deadlineAt.toISOString(),
  });

  return campaign;
}

/**
 * Per-(db, accountId, campaignId) async mutex that serializes `recordDecision` and `closeCampaign`
 * across both their Postgres reads/updates and their `chain.append` calls without nesting
 * `db.transaction` calls (which deadlocks single-connection drivers like PGlite).
 */
const campaignLocks = new WeakMap<Transactor, Map<string, Promise<void>>>();

async function withCampaignLock<T>(
  db: Transactor,
  accountId: string,
  campaignId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let byCampaign = campaignLocks.get(db);
  if (byCampaign === undefined) {
    byCampaign = new Map<string, Promise<void>>();
    campaignLocks.set(db, byCampaign);
  }
  const key = `${accountId}\0${campaignId}`;
  const prev = byCampaign.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  byCampaign.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (byCampaign.get(key) === tail) {
      byCampaign.delete(key);
    }
  }
}

/**
 * Record one reviewer decision. Fail-closed: requires the authenticated `actorId`, refuses
 * (`AuthzError`) any actor other than the campaign's assigned reviewer, refuses (`AuthzError`) a
 * reviewer deciding about themselves, refuses (`ConflictError`) a closed campaign, and refuses
 * (`ValidationError`) a reviewee outside the campaign's frozen roster. Runs under the same
 * per-campaign lock as `closeCampaign` across the Postgres close check and the chain append.
 */
export async function recordDecision(
  deps: CampaignDeps,
  input: RecordDecisionInput,
): Promise<{ readonly seq: number }> {
  const parsed = parseStrict(recordDecisionSchema, input);

  return withCampaignLock(
    deps.db,
    parsed.accountId,
    parsed.campaignId,
    async () => {
      const row = await withTenant(deps.db, parsed.accountId, (tx) =>
        selectCampaignRow(tx, parsed.campaignId),
      );
      if (parsed.actorId !== row.reviewer_id) {
        throw new AuthzError(
          "only the campaign's assigned reviewer may record decisions",
          { campaignId: parsed.campaignId },
        );
      }
      if (parsed.actorId === parsed.revieweeId) {
        throw new AuthzError(
          "a reviewer cannot record an access-review decision about themselves",
          { campaignId: parsed.campaignId, revieweeId: parsed.revieweeId },
        );
      }
      if (row.closed_at !== null) {
        throw new ConflictError(
          "access-review campaign is already closed in Postgres (if the closing chain entry is missing, call finishCampaignClose)",
          { campaignId: parsed.campaignId },
        );
      }
      if (!row.reviewees.includes(parsed.revieweeId)) {
        throw new ValidationError("reviewee is not on this campaign's roster", {
          campaignId: parsed.campaignId,
          revieweeId: parsed.revieweeId,
        });
      }

      const { entry } = await deps.chain.append(parsed.accountId, {
        kind: CAMPAIGN_DECISION_RECORD,
        campaignId: parsed.campaignId,
        reviewerId: row.reviewer_id,
        revieweeId: parsed.revieweeId,
        decision: parsed.decision,
      });
      return { seq: entry.seq };
    },
  );
}

/**
 * Close a campaign: due (now >= deadline) OR complete (every reviewee decided) — refuses
 * (`ConflictError`) otherwise, so a scheduler can never prematurely close a campaign still in its
 * window with reviewees left to decide.
 *
 * Updates Postgres (`SET closed_at = $2 WHERE id = $1 AND closed_at IS NULL`) BEFORE appending the
 * `campaign.closed` chain record so Postgres enforces a single winner even across multiple servers
 * (no duplicate closing entries on the WORM chain). If the chain append fails after Postgres
 * commits `closed_at`, call {@link finishCampaignClose} to write the missing closing entry using
 * the DB-authoritative `closed_at`.
 */
export async function closeCampaign(
  deps: CampaignDeps,
  input: CloseCampaignInput,
): Promise<ClosedAccessReviewCampaign> {
  const parsed = parseStrict(closeCampaignSchema, input);
  const now = nowOf(deps);

  return withCampaignLock(
    deps.db,
    parsed.accountId,
    parsed.campaignId,
    async () => {
      const row = await withTenant(deps.db, parsed.accountId, (tx) =>
        selectCampaignRow(tx, parsed.campaignId),
      );
      if (row.closed_at !== null) {
        throw new ConflictError(
          "access-review campaign is already closed in Postgres (if the closing chain entry is missing, call finishCampaignClose)",
          { campaignId: parsed.campaignId },
        );
      }
      const campaign = toCampaign(row);
      const entries = await deps.chain.load(parsed.accountId);
      const scan = scanCampaignDecisions(
        entries,
        parsed.campaignId,
        campaign.reviewees,
        { reviewerId: campaign.reviewerId },
      );
      const verdict = evaluateCampaignClose(
        scan,
        parsed.campaignId,
        now.getTime() >= campaign.deadlineAt.getTime(),
      );
      if (verdict.outcome === "refused") throw verdict.error;

      const closedAt = await withTenant(
        deps.db,
        parsed.accountId,
        async (tx) => {
          const res = await tx.query<{ id: string; closed_at: Date | string }>(
            `UPDATE access_review_campaign
                SET closed_at = $2
              WHERE id = $1 AND closed_at IS NULL
              RETURNING id, closed_at`,
            [parsed.campaignId, now.toISOString()],
          );
          const closedRow = res.rows[0];
          if (closedRow === undefined) {
            throw new ConflictError(
              "access-review campaign already closed in Postgres (if the closing chain entry is missing, call finishCampaignClose)",
              { campaignId: parsed.campaignId },
            );
          }
          return toDate(closedRow.closed_at, "closed_at");
        },
      );

      await deps.chain.append(parsed.accountId, {
        kind: CAMPAIGN_CLOSED_RECORD,
        campaignId: parsed.campaignId,
        closedAt: closedAt.toISOString(),
        reason: verdict.reason,
        unresolved: verdict.unresolved,
      });

      return { ...campaign, closedAt, unresolved: verdict.unresolved };
    },
  );
}

/**
 * Recovery path for a campaign whose Postgres `closed_at` was stamped by {@link closeCampaign}
 * before the `campaign.closed` chain append succeeded. Writes the missing `campaign.closed` record
 * using the DB-authoritative `closed_at` and the exact close reason produced by
 * `evaluateCampaignClose`; refuses (`ConflictError`) an open campaign; and if the closing record
 * already exists on the chain, returns it without appending a second close entry.
 *
 * Call this ONLY after `closeCampaign` failed, and from a single recovery caller: calling it from
 * two servers concurrently or while another server is still closing can append two closing entries.
 */
export async function finishCampaignClose(
  deps: CampaignDeps,
  input: CloseCampaignInput,
): Promise<ClosedAccessReviewCampaign> {
  const parsed = parseStrict(closeCampaignSchema, input);

  return withCampaignLock(
    deps.db,
    parsed.accountId,
    parsed.campaignId,
    async () => {
      const row = await withTenant(deps.db, parsed.accountId, (tx) =>
        selectCampaignRow(tx, parsed.campaignId),
      );
      if (row.closed_at === null) {
        throw new ConflictError(
          "access-review campaign is still open in Postgres; call closeCampaign instead",
          { campaignId: parsed.campaignId },
        );
      }
      const campaign = toCampaign(row);
      const closedAt = toDate(row.closed_at, "closed_at");
      const entries = await deps.chain.load(parsed.accountId);
      const existingClose = findCampaignCloseRecord(entries, parsed.campaignId);
      if (existingClose !== null) {
        const unresolved =
          existingClose.unresolved ??
          scanCampaignDecisions(
            entries,
            parsed.campaignId,
            campaign.reviewees,
            { reviewerId: campaign.reviewerId },
          ).unresolved;
        return { ...campaign, closedAt, unresolved };
      }

      const scan = scanCampaignDecisions(
        entries,
        parsed.campaignId,
        campaign.reviewees,
        { reviewerId: campaign.reviewerId },
      );
      const verdict = evaluateCampaignClose(scan, parsed.campaignId, true);
      if (verdict.outcome === "refused") throw verdict.error;
      await deps.chain.append(parsed.accountId, {
        kind: CAMPAIGN_CLOSED_RECORD,
        campaignId: parsed.campaignId,
        closedAt: closedAt.toISOString(),
        reason: verdict.reason,
        unresolved: verdict.unresolved,
      });

      return { ...campaign, closedAt, unresolved: verdict.unresolved };
    },
  );
}
