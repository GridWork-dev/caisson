// src/evidence/drift/alert-sink.ts — the drift-regression alert event + delivery port.
//
// `DriftAlertEvent` mirrors @caisson-sh/alerting's `AlertEvent` shape field-for-field (id/type/severity/
// tenantId/recipient/dedupeKey/title/body/createdAt): compliance-core stays dependency-free of
// @caisson-sh/alerting — the same precedent `external-anchor.ts` already set for @caisson-sh/audit-worm
// ("only the two grade literals are load-bearing here"). Because the shapes match exactly, a caller
// wires the REAL `AlertChannel[]` from @caisson-sh/alerting straight into `deliverToAll` — TypeScript's
// structural typing makes it assignable with no adapter, satisfying "route through the existing
// AlertChannel port, no new transport" without adding a runtime dependency to this package.
import { z } from "zod";
import { strictObject } from "@caisson-sh/kernel";

export const DRIFT_ALERT_EVENT_TYPE = "compliance.drift_regression";

export const driftAlertEventSchema = strictObject({
  id: z.string().trim().min(1).max(200),
  type: z.literal(DRIFT_ALERT_EVENT_TYPE),
  severity: z.enum(["info", "warning", "critical"]),
  tenantId: z.string().trim().min(1).max(200),
  recipient: z.string().trim().min(1).max(320),
  dedupeKey: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(5000),
  /** Epoch ms — mirrors `AlertEvent.createdAt`. */
  createdAt: z.number().int().nonnegative(),
});
export type DriftAlertEvent = z.infer<typeof driftAlertEventSchema>;

/** The delivery result shape — structurally identical to @caisson-sh/alerting's `DeliveryResult`. */
export interface DriftDeliveryResult {
  readonly channel: string;
  readonly ok: boolean;
  readonly error?: string;
}

/** The minimal delivery port — structurally identical to @caisson-sh/alerting's `AlertChannel`, so a
 *  real channel (email/webhook/Slack/Telegram/Discord/capture) is directly assignable here. */
export interface DriftAlertChannel {
  readonly name: string;
  deliver(event: DriftAlertEvent): Promise<DriftDeliveryResult>;
}

const DEDUPE_KEY_MAX = 200;

/**
 * Deterministic 64-bit (16 hex char) non-cryptographic hash of a reason string. Keeps
 * `alert-sink.ts` free of `node:crypto` while giving distinct reasons distinct `dedupeKey` values
 * so a new failure reason on an already-flagged control is not swallowed by alert-pipeline dedupe.
 */
function shortReasonHash(reason: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < reason.length; i += 1) {
    const c = reason.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, "0") +
    (h2 >>> 0).toString(16).padStart(8, "0")
  );
}

/** Build the alert event for one regression transition. Pure given `id`/`now` (both injected at the
 *  edge — the same clock/id-at-the-edge discipline `generate.ts` and the collector constructors use). */
export function buildDriftAlertEvent(input: {
  readonly id: string;
  readonly tenantId: string;
  readonly recipient: string;
  readonly controlId: string;
  readonly collectorId: string;
  readonly reason: string;
  readonly now: Date;
  readonly from?: "pass" | "flagged" | "absent";
}): DriftAlertEvent {
  const hashSuffix = `:${shortReasonHash(input.reason)}`;
  const prefix =
    `drift:${input.tenantId}:${input.controlId}:${input.collectorId}`.slice(
      0,
      DEDUPE_KEY_MAX - hashSuffix.length,
    );
  const dedupeKey = `${prefix}${hashSuffix}`;
  const isReasonChange = input.from === "flagged";
  return {
    id: input.id,
    type: DRIFT_ALERT_EVENT_TYPE,
    severity: "warning",
    tenantId: input.tenantId,
    recipient: input.recipient,
    dedupeKey,
    title: isReasonChange
      ? `Compliance drift: ${input.controlId} still failing, reason changed`
      : `Compliance drift: ${input.controlId} regressed`,
    body: isReasonChange
      ? `${input.controlId} (${input.collectorId}) still failing, reason changed: ${input.reason}`
      : `${input.controlId} (${input.collectorId}) newly flagged: ${input.reason}`,
    createdAt: input.now.getTime(),
  };
}

/** Deliver `event` to every channel, isolating one failing/throwing channel from the rest — mirrors
 *  @caisson-sh/alerting's own `deliverAll` per-channel isolation contract. */
export async function deliverToAll(
  event: DriftAlertEvent,
  channels: readonly DriftAlertChannel[],
): Promise<readonly DriftDeliveryResult[]> {
  return Promise.all(
    channels.map(async (channel): Promise<DriftDeliveryResult> => {
      try {
        return await channel.deliver(event);
      } catch (err) {
        return {
          channel: channel.name,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}
