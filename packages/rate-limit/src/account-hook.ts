// The base mcp-server's `checkRateLimit` port needs a concrete backing store to actually throttle
// anything — @caisson-sh/mcp-server declares the port but ships DB-free on purpose (no Postgres
// dependency added to that package). This hook backs the port with the RLS-scoped token-bucket store
// in account-store.ts, so any authenticated host that owns a tenant-scoped Postgres connection gains
// a per-account abuse throttle just by wiring this in.
//
// Hook outcomes:
//   - DENY (out of tokens)        → throw RateLimitError (kernel, HTTP 429) with a retry-after.
//   - pool checkout timeout      → DENY with a retry-after so saturation cannot bypass the limit.
//   - other store errors        → FAIL-OPEN: ALLOW the call and signal an alert
//                                    through the operator-supplied sink. A rate limit is an
//                                    abuse-throttle, NOT an auth boundary; an infrastructure fault
//                                    must never lock out an adopter. The alert sink is the
//                                    caller's telemetry/error surface, never `console.log`.
import { ConfigError, RateLimitError } from "@caisson-sh/kernel";
import {
  createMcpServer,
  type McpServer,
  type McpServerOptions,
} from "@caisson-sh/mcp-server";
import { withTenant, type Transactor } from "@caisson-sh/tenancy-rls";
import {
  checkRateLimit,
  type RateLimitConfig,
  type RateLimitDecision,
} from "./account-store.ts";

export interface RateLimitHookDeps {
  /** A tenant-capable client; the hook runs `checkRateLimit` inside `withTenant`. */
  db: Transactor;
  /**
   * Alert sink for a FAIL-OPEN event (store threw / unreachable). Receives the caught error and the
   * account it was checking. Wire this to the caller's structured-log / telemetry surface — NEVER
   * `console.log`. Omit only in tests; absent ⇒ the fail-open is silent (still allowed).
   */
  onStoreError?: (err: unknown, accountId: string) => void;
  /**
   * Optional bucket config applied when an account's row is FIRST provisioned. It does NOT mutate an
   * already-provisioned row — an existing account keeps its stored columns; change a live account's
   * limit via `setAccountRateLimit`. Omit to use `DEFAULT_RATE_LIMIT`.
   */
  config?: RateLimitConfig;
  /** Injectable epoch-ms clock (default `Date.now`) — deterministic in tests. */
  now?: () => number;
}

/**
 * Build the `(accountId) => Promise<void>` hook the MCP server awaits before every tool dispatch.
 * Resolves to allow; throws `RateLimitError` only on a genuine deny; fails OPEN (resolves + alerts)
 * on store errors other than a PostgreSQL pool checkout timeout.
 */
export function createRateLimitHook(
  deps: RateLimitHookDeps,
): (accountId: string) => Promise<void> {
  const clock = deps.now ?? Date.now;
  const config = deps.config === undefined ? undefined : { ...deps.config };
  if (config !== undefined) {
    for (const field of [
      "capacity",
      "refillAmount",
      "refillIntervalMs",
    ] as const) {
      const value = config[field];
      if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new ConfigError(
          `rate-limit config ${field} must be an integer from 1 to 2147483647`,
        );
      }
    }
  }
  return async (accountId: string): Promise<void> => {
    let decision: RateLimitDecision;
    try {
      decision = await withTenant(deps.db, accountId, (tx) =>
        checkRateLimit(tx, accountId, Math.trunc(clock()), config),
      );
    } catch (err) {
      deps.onStoreError?.(err, accountId);
      if (
        err instanceof Error &&
        (err.message === "timeout exceeded when trying to connect" ||
          err.message === "Connection terminated due to connection timeout")
      ) {
        throw new RateLimitError("MCP rate-limit store connection timed out", {
          retryAfterMs: 1000,
        });
      }
      return;
    }
    if (!decision.allowed) {
      throw new RateLimitError("MCP request rate limit exceeded", {
        retryAfterMs: decision.retryAfterMs,
      });
    }
  };
}

/** Build the MCP server with the Postgres-backed account throttle installed by default. */
export function createRateLimitedMcpServer(
  options: McpServerOptions,
  deps: RateLimitHookDeps,
): McpServer {
  const checkRateLimit = options.checkRateLimit ?? createRateLimitHook(deps);
  return createMcpServer({ ...options, checkRateLimit });
}
