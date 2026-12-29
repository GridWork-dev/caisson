// Private task-registry lookup shared by every driver (in-memory, Trigger.dev, Inngest, pg-boss,
// BullMQ): same map construction, same NotFoundError contract on an unregistered task name.
// Registration, payload parsing, scheduling, and provider worker semantics stay driver-local.
// Generic over the task shape so this module imports nothing from queue.ts (no-circular gate).
import {
  NotFoundError,
  ValidationError,
  parseStrict,
} from "@caisson-sh/kernel";
import type { ZodType } from "zod";

export function createTaskRegistry<T extends { readonly name: string }>(
  tasks: readonly T[],
): ReadonlyMap<string, T> {
  return new Map(tasks.map((task) => [task.name, task]));
}

/** The task registered under `name`, or the exact NotFoundError every driver already threw. */
export function requireRegisteredTask<T>(
  registry: ReadonlyMap<string, T>,
  name: string,
): T {
  const task = registry.get(name);
  if (task === undefined) {
    throw new NotFoundError(`No task registered for "${name}"`, {
      task: name,
    });
  }
  return task;
}

/** Admit the JSON input the worker will receive, without persisting schema transformations. */
export function durablePayload(schema: ZodType, payload: unknown): unknown {
  const parsed = parseStrict(schema, payload);
  if (payload === undefined) return parsed;
  let wire: unknown;
  try {
    const json = JSON.stringify(payload);
    if (json === undefined) throw new Error("no JSON value");
    wire = JSON.parse(json);
  } catch {
    throw new ValidationError("durable job payload must be JSON serializable");
  }
  parseStrict(schema, wire);
  return wire;
}

/** Accept the same schedule keys on both hosted queue transports. */
export function validateScheduleKey(key: string | undefined): void {
  if (key !== undefined && (key.length === 0 || /[^\w./-]/.test(key))) {
    throw new ValidationError(
      "schedule key must use letters, numbers, underscores, hyphens, periods or forward slashes",
    );
  }
}
