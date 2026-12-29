// @caisson-sh/retention-runner — `runErasure`. Runs every registered `ErasureTarget` with
// PER-TARGET ERROR ISOLATION: one failing store never aborts the run or the others (the
// `Promise.allSettled` shape: each target's own throw is caught and recorded, not propagated), then
// writes exactly one reason-tagged audit row via the injected sink.
import { parseStrict, ValidationError } from "@caisson-sh/kernel";
import type { ErasureTarget } from "./targets.ts";
import type { RetentionAuditSink } from "./audit-sink.ts";
import { erasureRequestSchema } from "./types.ts";
import type {
  ErasureRequest,
  ErasureFailureHandler,
  RetentionRunResult,
  TargetResult,
} from "./types.ts";

/** Erase one target, catching any throw into a `TargetResult` rather than propagating it. */
async function eraseOne(
  target: ErasureTarget,
  subjectId: string,
  tenantId: string,
  onTargetFailure?: ErasureFailureHandler,
): Promise<TargetResult> {
  try {
    await target.erase(subjectId, tenantId);
    return { target: target.name, ok: true };
  } catch (cause) {
    try {
      void Promise.resolve(onTargetFailure?.(target.name, cause)).catch(
        () => undefined,
      );
    } catch {
      // Diagnostics cannot keep the erasure audit row from being written.
    }
    return {
      target: target.name,
      ok: false,
      error: "erasure target failed",
    };
  }
}

/**
 * Run `request` against every `target`, then write one audit row via `sink`. `now` is injected
 * (defaults to the real clock) so the run is deterministically testable — never call `Date.now()`
 * inline. The request is validated with `parseStrict` — an unknown field or bad `reason` throws
 * `ValidationError` before any target runs. `onTargetFailure` is an opt-in private diagnostic
 * callback. Its result is never copied into the audit row.
 */
export async function runErasure(
  request: ErasureRequest,
  targets: ErasureTarget[],
  sink: RetentionAuditSink,
  now: () => number = Date.now,
  onTargetFailure?: ErasureFailureHandler,
): Promise<RetentionRunResult> {
  const { subjectId, tenantId, reason } = parseStrict(
    erasureRequestSchema,
    request,
  );

  if (targets.length === 0) {
    throw new ValidationError("At least one erasure target is required");
  }

  const results = await Promise.all(
    targets.map((target) =>
      eraseOne(target, subjectId, tenantId, onTargetFailure),
    ),
  );

  const row: RetentionRunResult = {
    subjectId,
    tenantId,
    reason,
    results,
    at: now(),
  };
  await sink.record(row);
  return row;
}
