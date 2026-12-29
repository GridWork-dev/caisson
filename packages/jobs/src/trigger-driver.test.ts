import { describe, expect, spyOn, test } from "bun:test";
import { idempotencyKeys, tasks as triggerTasks } from "@trigger.dev/sdk";
import { z } from "zod";
import {
  ConfigError,
  NotFoundError,
  strictObject,
  ValidationError,
} from "@caisson-sh/kernel";
import { defineTask } from "./index.ts";
import { createTriggerJobQueue, type TriggerClient } from "./trigger-driver.ts";

const grantSchema = strictObject({
  accountId: z.string(),
  amount: z.number(),
});

/** A fake `TriggerClient` that records every call instead of touching the network. */
function createFakeClient(): TriggerClient & {
  readonly calls: ReadonlyArray<{
    taskId: string;
    payload: unknown;
    options: { idempotencyKey?: string } | undefined;
  }>;
} {
  const calls: Array<{
    taskId: string;
    payload: unknown;
    options: { idempotencyKey?: string } | undefined;
  }> = [];
  return {
    async trigger(taskId, payload, options) {
      calls.push({ taskId, payload, options });
      return { id: "run_fake" };
    },
    get calls() {
      return calls;
    },
  };
}

describe("trigger.dev job queue", () => {
  test("enqueue triggers the injected client with the validated payload", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue(
      [defineTask("grant-credits", grantSchema, async () => {})],
      { client },
    );

    await queue.enqueue("grant-credits", { accountId: "acct_a", amount: 100 });

    expect(client.calls).toEqual([
      {
        taskId: "grant-credits",
        payload: { accountId: "acct_a", amount: 100 },
        options: undefined,
      },
    ]);
  });

  test("enqueue to an unknown task name throws NotFoundError without calling the client", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue([], { client });

    await expect(queue.enqueue("missing", {})).rejects.toThrow(NotFoundError);
    expect(client.calls).toEqual([]);
  });

  test("enqueue with an invalid payload throws ValidationError without calling the client", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue(
      [defineTask("grant-credits", grantSchema, async () => {})],
      { client },
    );

    await expect(
      queue.enqueue("grant-credits", { accountId: "acct_a", amount: "lots" }),
    ).rejects.toThrow(ValidationError);
    expect(client.calls).toEqual([]);
  });

  test("leaves dates, bigints and maps to the Trigger.dev serializer", async () => {
    const client = createFakeClient();
    const payload = {
      stamp: new Date(0),
      value: 2n,
      labels: new Map([["k", "v"]]),
    };
    const queue = createTriggerJobQueue(
      [
        defineTask(
          "typed-payload",
          z.object({
            stamp: z.date(),
            value: z.bigint(),
            labels: z.map(z.string(), z.string()),
          }),
          async () => {},
        ),
      ],
      { client },
    );
    await queue.enqueue("typed-payload", payload);
    expect(client.calls[0]?.payload).toEqual(payload);
  });

  test("sends a task whose schema allows an absent payload", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue(
      [defineTask("no-input", z.undefined(), async () => {})],
      { client },
    );
    await queue.enqueue("no-input", undefined);
    expect(client.calls).toEqual([
      { taskId: "no-input", payload: undefined, options: undefined },
    ]);
  });

  test("constructing without a secretKey or client throws ConfigError", () => {
    expect(() =>
      createTriggerJobQueue(
        [defineTask("grant-credits", grantSchema, async () => {})],
        {},
      ),
    ).toThrow(ConfigError);
  });

  test("constructing with an empty secretKey throws ConfigError", () => {
    expect(() => createTriggerJobQueue([], { secretKey: "" })).toThrow(
      ConfigError,
    );
  });

  test("constructing with a secretKey configures the SDK client without network access", () => {
    const queue = createTriggerJobQueue(
      [defineTask("grant-credits", grantSchema, async () => {})],
      { secretKey: "tr_test_fake", apiUrl: "https://trigger.example.com" },
    );

    expect(typeof queue.enqueue).toBe("function");
  });
});

describe("trigger.dev idempotent enqueue", () => {
  test("uses a global SDK key even when called from another task", async () => {
    const sdkKey = await idempotencyKeys.create("retry-1", { scope: "global" });
    const createKey = spyOn(idempotencyKeys, "create");
    const stopBeforeNetwork = new Error("SDK call intercepted");
    const trigger = spyOn(triggerTasks, "trigger").mockImplementation(
      async () => {
        throw stopBeforeNetwork;
      },
    );
    try {
      const queue = createTriggerJobQueue(
        [defineTask("sdk-grant-credits", grantSchema, async () => {})],
        { secretKey: "tr_test_fake", apiUrl: "https://trigger.invalid" },
      );
      const payload = { accountId: "acct_a", amount: 1 };
      const options = { idempotencyKey: "retry-1" };
      await expect(
        queue.enqueue("sdk-grant-credits", payload, options),
      ).rejects.toBe(stopBeforeNetwork);
      expect(createKey).toHaveBeenCalledWith("retry-1", { scope: "global" });
      expect(trigger).toHaveBeenCalledWith("sdk-grant-credits", payload, {
        idempotencyKey: sdkKey,
      });
    } finally {
      trigger.mockRestore();
      createKey.mockRestore();
    }
  });

  test("passes idempotencyKey straight through as trigger()'s native option", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue(
      [defineTask("grant-credits", grantSchema, async () => {})],
      { client },
    );

    await queue.enqueue(
      "grant-credits",
      { accountId: "acct_a", amount: 1 },
      { idempotencyKey: "retry-1" },
    );

    expect(client.calls).toEqual([
      {
        taskId: "grant-credits",
        payload: { accountId: "acct_a", amount: 1 },
        options: { idempotencyKey: "retry-1" },
      },
    ]);
  });
});

describe("trigger.dev work()", () => {
  test("resolves a no-op WorkHandle for a registered task — Trigger.dev's real consumer is the deploy-side task", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue(
      [defineTask("grant-credits", grantSchema, async () => {})],
      { client },
    );

    const handle = await queue.work("grant-credits");
    expect(typeof handle.stop).toBe("function");
    await expect(handle.stop()).resolves.toBeUndefined();
  });

  test("rejects an unregistered task name with NotFoundError", async () => {
    const client = createFakeClient();
    const queue = createTriggerJobQueue([], { client });

    await expect(queue.work("missing")).rejects.toThrow(NotFoundError);
  });
});
