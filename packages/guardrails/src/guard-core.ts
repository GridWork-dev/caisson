// Runtime-neutral guard core shared by the synchronous Node entry and the async WebCrypto entry.
// Blocking events are metadata-only; the guarded text never reaches the event sink.
import type { EventSink, OpsEvent } from "@caisson-sh/kernel";
import {
  ConfigError,
  GuardrailError,
  guardrailBlockSchema,
  looksLikeSecret,
} from "@caisson-sh/kernel/browser";
import type {
  GuardCategory,
  ModerationResult,
  Moderator,
} from "./moderator.ts";
import {
  assertSafeModeratorRegexes,
  moderateWithDeadline,
  parseModerationResult,
} from "./moderator.ts";
import { assertBoundedGuardText } from "./pii-core.ts";

const DEFAULT_TIMEOUT_MS = 2_000;
/** The longest time a JavaScript timer can wait. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Policy fields shared by every runtime-specific guard. */
export interface GuardPolicyBase {
  readonly policyName: string;
  readonly moderator: Moderator;
  readonly failOpen?: boolean;
  readonly timeoutMs?: number;
  readonly cheapDeny?: readonly RegExp[];
}

/** Per-call tenant/event dependencies, with injectable time/id for deterministic tests. */
export interface GuardRuntime {
  readonly tenantId: string;
  readonly sink: EventSink;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

function emitBlock(
  stage: "input" | "output",
  category: GuardCategory,
  failClosed: boolean,
  policy: GuardPolicyBase,
  runtime: GuardRuntime,
): void {
  try {
    const occurredAt = (runtime.now?.() ?? new Date()).toISOString();
    const block = guardrailBlockSchema.parse({
      blockId: runtime.newId?.() ?? crypto.randomUUID(),
      tenantId: runtime.tenantId,
      stage,
      category,
      policy: policy.policyName,
      failClosed,
      occurredAt,
    });
    const event: OpsEvent = {
      name: "guardrail.blocked",
      timestamp: block.occurredAt,
      tenantId: block.tenantId,
      attributes: {
        blockId: block.blockId,
        stage: block.stage,
        category: block.category,
        policy: block.policy,
        failClosed: block.failClosed,
      },
    };
    void Promise.resolve(runtime.sink.emit(event)).catch(() => {});
  } catch {
    // A sink that throws, or an id or name that the event schema refuses, must never replace the block
    // verdict — telemetry is best-effort, the GuardrailError is the contract.
  }
}

function block(
  stage: "input" | "output",
  category: GuardCategory,
  failClosed: boolean,
  policy: GuardPolicyBase,
  runtime: GuardRuntime,
): never {
  emitBlock(stage, category, failClosed, policy, runtime);
  throw new GuardrailError(stage, category);
}

/** Run the cheap and secret gates, then the configured moderator under its deadline. */
export async function moderateGuard(
  stage: "input" | "output",
  text: string,
  policy: GuardPolicyBase,
  runtime: GuardRuntime,
): Promise<void> {
  // DoS ceilings run before ANY per-character work: an oversized text or an
  // unsafe caller-configured pattern is a caller error (plain throw, no block event), never a
  // moderation verdict.
  assertBoundedGuardText(text);
  // A timer turns NaN, Infinity and very large values into about 1 ms: every moderator would time out, and
  // with `failOpen` every text would pass.
  const timeoutMs = policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
    throw new ConfigError(
      `guardrails: timeoutMs must be above 0 and at most ${MAX_TIMEOUT_MS}`,
    );
  }
  if (policy.cheapDeny !== undefined) {
    assertSafeModeratorRegexes(policy.cheapDeny);
    for (const pattern of policy.cheapDeny) {
      pattern.lastIndex = 0;
      if (pattern.test(text)) {
        block(stage, "moderation", false, policy, runtime);
      }
    }
  }
  if (looksLikeSecret(text)) {
    block(stage, "secret", false, policy, runtime);
  }
  let raw: unknown;
  try {
    raw = await moderateWithDeadline(policy.moderator, text, timeoutMs);
  } catch {
    // Outage/timeout — the ONLY class `failOpen` covers.
    if (policy.failOpen === true) return;
    block(stage, "moderation", true, policy, runtime);
  }
  let result: ModerationResult;
  try {
    result = parseModerationResult(raw);
  } catch {
    // A malformed verdict is a driver defect, never an outage: `failOpen` must not cover it,
    // or a `flagged: true` verdict carrying an extra key would silently pass.
    block(stage, "moderation", true, policy, runtime);
  }
  if (result.flagged) {
    block(stage, result.category, false, policy, runtime);
  }
}

/** Guard an output before it reaches the caller. */
export async function guardOutput(
  text: string,
  policy: GuardPolicyBase,
  runtime: GuardRuntime,
): Promise<void> {
  await moderateGuard("output", text, policy, runtime);
}
