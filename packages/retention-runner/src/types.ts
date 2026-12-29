// @caisson-sh/retention-runner — request/result types. The erasure boundary is the ONE Zod
// `.strict()` entry point (`erasureRequestSchema`); `TargetResult`/`RetentionRunResult` are plain
// data shapes produced by `runErasure` and consumed by the audit sink.
import { strictObject } from "@caisson-sh/kernel";
import { z } from "zod";

/**
 * The three erasure triggers. `auto_90d` is the recurring scheduled sweep; `ccpa_request`
 * and `operator_manual` are one-shot, operator/subject-triggered calls straight into `runErasure`.
 * Closed enum — an unrecognized reason fails strict parsing rather than silently tagging the row.
 */
export const ERASURE_REASONS = [
  "auto_90d",
  "ccpa_request",
  "operator_manual",
] as const;

/** Zod enum over {@link ERASURE_REASONS}. */
export const erasureReasonSchema = z.enum(ERASURE_REASONS);

export type ErasureReason = z.infer<typeof erasureReasonSchema>;

const opaqueErasureId = z.string().refine((id) => id.trim().length > 0, {
  message: "Erasure identifier must not be blank",
});

/**
 * The erasure request. `.strict()` — an unknown field fails closed rather than being silently
 * dropped. `subjectId`/`tenantId` are opaque caller-supplied identifiers (no shape assumed here).
 */
export const erasureRequestSchema = strictObject({
  subjectId: opaqueErasureId,
  tenantId: opaqueErasureId,
  reason: erasureReasonSchema,
});

export type ErasureRequest = z.infer<typeof erasureRequestSchema>;

/**
 * Optional private diagnostic sink. It receives the original thrown value, which may hold
 * credentials or personal data. Route it through your target's own safe diagnostics.
 */
export type ErasureFailureHandler = (
  target: string,
  error: unknown,
) => void | Promise<void>;

/** One target's outcome. A failure carries a fixed message safe for the audit row. */
export interface TargetResult {
  target: string;
  ok: boolean;
  error?: string;
}

/** One `runErasure` run: every target's outcome plus the reason tag, written as one audit row. */
export interface RetentionRunResult {
  subjectId: string;
  tenantId: string;
  reason: ErasureReason;
  results: TargetResult[];
  at: number;
}
