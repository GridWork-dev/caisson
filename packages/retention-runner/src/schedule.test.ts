import { describe, expect, test } from "bun:test";
import { createInMemoryQueue } from "@caisson-sh/jobs";
import type { EnqueueOptions, JobQueue } from "@caisson-sh/jobs";
import { createCaptureTarget } from "./targets.ts";
import { createCaptureAuditSink } from "./audit-sink.ts";
import {
  AUTO_90D_SWEEP_TASK,
  defineRetentionTask,
  enqueueAutoSweep,
} from "./schedule.ts";

/** A `JobQueue` that records every enqueue instead of running it — asserts the options passed. */
function recordingQueue(): JobQueue & {
  readonly calls: ReadonlyArray<{
    name: string;
    payload: unknown;
    options: EnqueueOptions | undefined;
  }>;
} {
  const calls: Array<{
    name: string;
    payload: unknown;
    options: EnqueueOptions | undefined;
  }> = [];
  return {
    calls,
    async enqueue(name, payload, options) {
      calls.push({ name, payload, options });
    },
  };
}

describe("defineRetentionTask", () => {
  test("the sweep task enqueues + runs on an in-memory JobQueue", async () => {
    const target = createCaptureTarget();
    const sink = createCaptureAuditSink();
    const queue = createInMemoryQueue([
      defineRetentionTask({ targets: [target], sink, now: () => 3_000 }),
    ]);

    await queue.enqueue(AUTO_90D_SWEEP_TASK, {
      subjectId: "sub_5",
      tenantId: "ten_5",
    });

    expect(target.erased).toEqual([{ subjectId: "sub_5", tenantId: "ten_5" }]);
    expect(sink.rows).toEqual([
      {
        subjectId: "sub_5",
        tenantId: "ten_5",
        reason: "auto_90d",
        results: [{ target: "capture", ok: true }],
        at: 3_000,
      },
    ]);
  });

  for (const partial of [false, true]) {
    test(`the queue records ${partial ? "partial" : "total"} erasure failure after the audit row`, async () => {
      const sink = createCaptureAuditSink();
      const capture = createCaptureTarget();
      const failures: { target: string; cause: unknown }[] = [];
      const failed = {
        name: "failed",
        async erase() {
          throw new Error("fixture failure");
        },
      };
      const queue = createInMemoryQueue([
        defineRetentionTask({
          targets: partial ? [failed, capture] : [failed],
          sink,
          async onTargetFailure(target, cause) {
            failures.push({ target, cause });
            throw new Error("fixture diagnostic sink failed");
          },
        }),
      ]);
      const payload = { tenantId: "tenant", subjectId: "subject" };
      await expect(enqueueAutoSweep(queue, payload)).rejects.toThrow(
        "Erasure sweep failed",
      );
      expect((await queue.getQueueState(AUTO_90D_SWEEP_TASK)).failedCount).toBe(
        1,
      );
      expect(failures).toEqual([
        { target: "failed", cause: new Error("fixture failure") },
      ]);
      expect(JSON.stringify(sink.rows)).not.toContain("fixture failure");
      expect(sink.rows[0]?.results[0]).toEqual({
        target: "failed",
        ok: false,
        error: "erasure target failed",
      });
      expect(capture.erased).toEqual(partial ? [payload] : []);
    });
  }
});

describe("enqueueAutoSweep (overlap-safe)", () => {
  test("enqueues the sweep with a per-(tenant,subject) singletonKey", async () => {
    const q = recordingQueue();
    await enqueueAutoSweep(q, { subjectId: "sub_5", tenantId: "ten_5" });
    expect(q.calls).toEqual([
      {
        name: AUTO_90D_SWEEP_TASK,
        payload: { subjectId: "sub_5", tenantId: "ten_5" },
        options: { singletonKey: JSON.stringify(["ten_5", "sub_5"]) },
      },
    ]);
  });

  test("keeps distinct opaque tenant/subject pairs separate during a running sweep", async () => {
    const capture = createCaptureTarget();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const target = {
      name: capture.name,
      async erase(subjectId: string, tenantId: string) {
        await capture.erase(subjectId, tenantId);
        if (tenantId === "a:b") {
          started.resolve();
          await release.promise;
        }
      },
    };
    const queue = createInMemoryQueue([
      defineRetentionTask({
        targets: [target],
        sink: createCaptureAuditSink(),
      }),
    ]);
    const first = { tenantId: "a:b", subjectId: "c" };
    const distinct = { tenantId: "a", subjectId: "b:c" };
    const running = enqueueAutoSweep(queue, first);
    await started.promise;
    try {
      await enqueueAutoSweep(queue, distinct);
      expect(capture.erased).toEqual([first, distinct]);
    } finally {
      release.resolve();
      await running;
    }
  });

  test("runs the sweep end-to-end on an in-memory queue", async () => {
    const target = createCaptureTarget();
    const sink = createCaptureAuditSink();
    const queue = createInMemoryQueue([
      defineRetentionTask({ targets: [target], sink, now: () => 3_000 }),
    ]);

    await enqueueAutoSweep(queue, { subjectId: "sub_9", tenantId: "ten_9" });

    expect(target.erased).toEqual([{ subjectId: "sub_9", tenantId: "ten_9" }]);
  });
});
