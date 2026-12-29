// @caisson-sh/retention-runner — the recurring `auto_90d` sweep as a `@caisson-sh/jobs` task.
// `ccpa_request`/`operator_manual` are operator/subject-triggered one-shot calls straight into
// `runErasure` (no queue — see README); only the recurring sweep is enqueued.
import { defineTask } from "@caisson-sh/jobs";
import type { JobQueue, TaskDefinition } from "@caisson-sh/jobs";
import { InternalError } from "@caisson-sh/kernel";
import type { z } from "zod";
import { erasureRequestSchema, type ErasureFailureHandler } from "./types.ts";
import type { ErasureTarget } from "./targets.ts";
import type { RetentionAuditSink } from "./audit-sink.ts";
import { runErasure } from "./run-erasure.ts";

/** The `JobQueue` task name the `auto_90d` sweep enqueues under. */
export const AUTO_90D_SWEEP_TASK = "retention.auto_90d_sweep";

/** The sweep payload: which subject/tenant to erase. `.strict()` — no extra fields. */
export const autoSweepPayloadSchema = erasureRequestSchema.pick({
  subjectId: true,
  tenantId: true,
});

export type AutoSweepPayload = z.infer<typeof autoSweepPayloadSchema>;

export interface RetentionTaskDeps {
  targets: ErasureTarget[];
  sink: RetentionAuditSink;
  /** Injected clock, forwarded to `runErasure`; defaults to the real clock. */
  now?: () => number;
  onTargetFailure?: ErasureFailureHandler;
}

/**
 * Define the `auto_90d` sweep as a `@caisson-sh/jobs` `TaskDefinition`. Register it on a `JobQueue`
 * (the shipped `createInMemoryQueue` in dev/test; Trigger.dev in prod) and enqueue
 * `AUTO_90D_SWEEP_TASK` with an `AutoSweepPayload` for each subject due for erasure.
 */
/**
 * Enqueue one subject's `auto_90d` erasure sweep. On queues that honor `singletonKey`, a running
 * sweep suppresses duplicates of the same tenant/subject pair. Encode both opaque ids as a tuple
 * so embedded delimiters cannot cause distinct pairs to share a key.
 */
export async function enqueueAutoSweep(
  queue: JobQueue,
  payload: AutoSweepPayload,
): Promise<void> {
  await queue.enqueue(AUTO_90D_SWEEP_TASK, payload, {
    singletonKey: JSON.stringify([payload.tenantId, payload.subjectId]),
  });
}

export function defineRetentionTask(
  deps: RetentionTaskDeps,
): TaskDefinition<unknown> {
  return defineTask(
    AUTO_90D_SWEEP_TASK,
    autoSweepPayloadSchema,
    async (payload: AutoSweepPayload): Promise<void> => {
      const result = await runErasure(
        {
          subjectId: payload.subjectId,
          tenantId: payload.tenantId,
          reason: "auto_90d",
        },
        deps.targets,
        deps.sink,
        deps.now,
        deps.onTargetFailure,
      );
      if (result.results.some((target) => !target.ok)) {
        throw new InternalError("Erasure sweep failed for one or more targets");
      }
    },
  );
}
