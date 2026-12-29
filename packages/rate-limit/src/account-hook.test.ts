import { expect, test } from "bun:test";
import { ConfigError, RateLimitError } from "@caisson-sh/kernel";
import type { Transactor } from "@caisson-sh/tenancy-rls";
import { createRateLimitHook } from "./account-hook.ts";

function unavailableStore(error: Error): Transactor {
  return {
    async transaction() {
      throw error;
    },
  };
}

test.each([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
])(
  "a PostgreSQL pool timeout denies the call and reports the store error: %s",
  async (message) => {
    const error = new Error(message);
    const alerts: Error[] = [];
    const hook = createRateLimitHook({
      db: unavailableStore(error),
      onStoreError: (cause) => {
        if (cause instanceof Error) alerts.push(cause);
      },
    });

    await expect(hook("acct_a")).rejects.toBeInstanceOf(RateLimitError);
    expect(alerts).toEqual([error]);
  },
);

test("an ordinary store error keeps the availability fallback", async () => {
  const hook = createRateLimitHook({
    db: unavailableStore(new Error("store unavailable")),
  });
  await expect(hook("acct_a")).resolves.toBeUndefined();
});

test.each([
  { capacity: 1, refillAmount: 1, refillIntervalMs: 30 * 24 * 60 * 60 * 1000 },
  { capacity: 0, refillAmount: 1, refillIntervalMs: 1000 },
  { capacity: 1, refillAmount: 1.5, refillIntervalMs: 1000 },
  { capacity: 1, refillAmount: 1, refillIntervalMs: Number.NaN },
])("rejects a bucket configuration PostgreSQL cannot store: %o", (config) => {
  expect(() =>
    createRateLimitHook({
      db: unavailableStore(new Error("unused")),
      config,
    }),
  ).toThrow(ConfigError);
});

test("accepts the largest refill interval PostgreSQL can store", () => {
  expect(
    createRateLimitHook({
      db: unavailableStore(new Error("unused")),
      config: { capacity: 1, refillAmount: 1, refillIntervalMs: 2_147_483_647 },
    }),
  ).toBeInstanceOf(Function);
});
