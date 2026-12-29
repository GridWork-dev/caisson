// The MCP `run_start`/`run_status` host callbacks. `@caisson-sh/mcp-server`
// is the base package that owns the `registerTool` seam (`run-tools.ts` there) and never imports
// this composition package at runtime — so, exactly like the `generate` tool's `onGenerate` host
// hook, the ACTUAL loop/store wiring lives HERE and is injected into the server as a plain callback
// pair at construction time. This mirrors the seam's existing shape, not a new one.
//
// `buildRunTools` assembles a `{runStart, runStatus}` pair structurally compatible with
// `@caisson-sh/mcp-server`'s `RunToolsOptions` port (duck-typed — no reverse dependency on mcp-server
// needed; every field mcp-server reads is a plain function this module already exports the exact
// shape of).
//
// `run_start` opens a governed run through the SAME `runToolLoop` seam `caisson run start` and the
// CLI's future callers would drive — one prompt in, one bounded run out (parked/completed/failed).
// `run_status` reads the run-state snapshot (never `parked_state` — `RunStateStore.read()` never
// selects that column at all, encrypted or not) PLUS the full trajectory `project()` fold — the rich
// view that the base package cannot build (agent-trajectory's `project()` is unavailable to the
// open CLI, see `packages/cli/src/run.ts`'s hand-rolled summary for that constrained lane).
import { z } from "zod";
import { parseStrict, strictObject } from "@caisson-sh/kernel";
import type { AiSettings } from "@caisson-sh/ai-config";
import type { TenantExecutor, Transactor } from "@caisson-sh/tenancy-rls";
import {
  createPgRunStateStore,
  createPgTrajectoryStore,
  project,
  type RunProjection,
  type RunStateSnapshot,
} from "@caisson-sh/agent-trajectory";
import { type FieldCryptoContext } from "@caisson-sh/field-crypto";
import type { MeterConfig } from "@caisson-sh/ai-meter";
import {
  runToolLoop,
  type LoopTool,
  type ToolLoopResult,
} from "./agent-loop.ts";
import type { GuardConfig, ModelResolver } from "./gateway.ts";

/** Fixed, server-side configuration for every `run_start` call — never per-request (the caller's
 *  ONLY request-shaped input is the prompt; everything else is the deployment's own governance
 *  policy, identical to how every other metered surface in this package is configured once). */
export interface RunToolsDeps {
  readonly tx: Transactor;
  readonly settings: AiSettings;
  readonly resolveModel: ModelResolver;
  readonly guard: GuardConfig;
  readonly meter?: MeterConfig;
  readonly lane: string;
  readonly agentId: string;
  readonly tools: Readonly<Record<string, LoopTool>>;
  readonly maxSteps: number;
  readonly creditBudget: number;
  readonly maxOutputTokens?: number;
  /** Binds one tenant transaction plus the request-local context sealing `parked_state`. */
  readonly fieldCryptoContext: FieldCryptoContextRunner;
}

/** Async bind-time boundary supplying one scoped executor and disposable/dev crypto context. */
export interface FieldCryptoContextRunner {
  <T>(
    accountId: string,
    fn: (tx: TenantExecutor, ctx: FieldCryptoContext) => Promise<T>,
  ): Promise<T>;
}

const runStartArgs = strictObject({ prompt: z.string().min(1).max(4000) });
const runStatusArgs = strictObject({ runId: z.string().min(1).max(128) });

export interface RunStatusResult {
  readonly runState: RunStateSnapshot | undefined;
  readonly projection: RunProjection;
}

/** The minimal ctx shape both tool callbacks need — a duck-typed match of `@caisson-sh/mcp-server`'s
 *  `RunToolsOptions.runStart`/`runStatus` ctx, so this module needs no import from that package. */
interface RunToolCtx {
  readonly accountId: string;
  readonly args: unknown;
}

function storesFor(
  deps: RunToolsDeps,
  accountId: string,
): {
  store: ReturnType<typeof createPgTrajectoryStore>;
  runState: ReturnType<typeof createPgRunStateStore>;
} {
  return {
    store: createPgTrajectoryStore(deps.tx, accountId),
    runState: createPgRunStateStore(deps.tx, accountId, (fn) =>
      deps.fieldCryptoContext(accountId, fn),
    ),
  };
}

/**
 * Build the `{runStart, runStatus}` callback pair `@caisson-sh/mcp-server`'s `run-tools.ts` seam
 * invokes per call, one governed `RunToolsDeps` configuration per deployment.
 */
export function buildRunTools(deps: RunToolsDeps): {
  readonly runStart: (ctx: RunToolCtx) => Promise<ToolLoopResult>;
  readonly runStatus: (ctx: RunToolCtx) => Promise<RunStatusResult>;
} {
  return {
    async runStart({ accountId, args }): Promise<ToolLoopResult> {
      const input = parseStrict(runStartArgs, args);
      const { store, runState } = storesFor(deps, accountId);
      const scopedGuard: GuardConfig = {
        ...deps.guard,
        runtime: { ...deps.guard.runtime, tenantId: accountId },
      };
      const result = await runToolLoop({
        tx: deps.tx,
        accountId,
        settings: deps.settings,
        resolveModel: deps.resolveModel,
        guard: scopedGuard,
        ...(deps.meter !== undefined ? { meter: deps.meter } : {}),
        lane: deps.lane,
        agentId: deps.agentId,
        prompt: input.prompt,
        tools: deps.tools,
        maxSteps: deps.maxSteps,
        creditBudget: deps.creditBudget,
        store,
        runState,
        ...(deps.maxOutputTokens !== undefined
          ? { maxOutputTokens: deps.maxOutputTokens }
          : {}),
      });
      if (result.status === "failed" && result.failure !== undefined) {
        try {
          await scopedGuard.runtime.sink.emit({
            name: "mcp.run_failed",
            timestamp: new Date().toISOString(),
            tenantId: accountId,
            attributes: {
              runId: result.runId,
              code: result.failure.code,
              error: result.failure.message,
            },
          });
        } catch {
          // Best-effort ops event — never leak raw error detail back to the MCP caller.
        }
        return {
          ...result,
          failure: {
            code: result.failure.code,
            message: `run failed (${result.failure.code})`,
          },
        };
      }
      return result;
    },

    async runStatus({ accountId, args }): Promise<RunStatusResult> {
      const input = parseStrict(runStatusArgs, args);
      const { store, runState } = storesFor(deps, accountId);
      const [snapshot, events] = await Promise.all([
        runState.read(input.runId),
        store.read(input.runId),
      ]);
      return { runState: snapshot, projection: project(events) };
    },
  };
}
