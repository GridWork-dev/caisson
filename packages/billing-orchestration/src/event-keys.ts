// src/event-keys.ts — the PURE half of the dual-layer webhook idempotency. This module decides what
// a claim key may be and how the per-effect composite is spelled; it never touches a database. Its
// only non-relative edge is the browser-safe `@caisson-sh/kernel` barrel, which is what lets it
// ride the `./browser` entry.
//
// The claim ITSELF — `INSERT INTO billing_processed_event … ON CONFLICT DO NOTHING RETURNING`, run
// inside the caller's `withTenant` transaction against a `TenantExecutor` — stays in idempotency.ts
// and is irreducibly server-only. Nothing here weakens that: a caller holding these functions can
// validate and spell a key, and can claim nothing.
//
// idempotency.ts is the only in-package caller, so the guards live in exactly one place and the
// messages below are the ones the published `processEvent` / `withIdempotentSideEffect` have always
// thrown, verbatim.
import { ValidationError } from "@caisson-sh/kernel";

/**
 * Refuse a blank provider event id: it would collapse every unattributed event onto one row. Fails
 * closed, before any claim is attempted.
 *
 * `caller` names the entry point in the thrown message, so a rejection points at the layer the
 * caller actually invoked.
 */
export function assertValidSourceEventId(
  sourceEventId: string,
  caller: string,
): void {
  if (sourceEventId.length === 0) {
    throw new ValidationError(`${caller} requires a non-empty sourceEventId`);
  }
}

/**
 * The key {@link import("./idempotency.ts").processEvent} claims an event under. Outer keys and the
 * per-effect composite `${key}:${sideEffect}` share one table, so `:` may stand only between the two.
 * LemonSqueezy and Polar ids contain it, so it is escaped here. An id without `:` is used as it is:
 * every key stored before this existed still matches.
 */
export function processedEventKey(sourceEventId: string): string {
  assertValidSourceEventId(sourceEventId, "processEvent");
  return sourceEventId.includes(":")
    ? sourceEventId.replaceAll("%", "%25").replaceAll(":", "%3A")
    : sourceEventId;
}

/**
 * The per-effect claim key for {@link import("./idempotency.ts").withIdempotentSideEffect}: check the
 * sourceEventId, refuse a blank effect name, then compose. The caller name is fixed to
 * `withIdempotentSideEffect` because that is the one layer this key shape belongs to.
 */
export function sideEffectEventKey(
  sourceEventId: string,
  sideEffect: string,
): string {
  assertValidSourceEventId(sourceEventId, "withIdempotentSideEffect");
  if (sideEffect.length === 0) {
    throw new ValidationError(
      "withIdempotentSideEffect requires a non-empty sideEffect",
    );
  }
  return `${processedEventKey(sourceEventId)}:${sideEffect}`;
}
