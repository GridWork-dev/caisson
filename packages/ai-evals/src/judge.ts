// @caisson-sh/ai-evals — the model-judge port + cassette record/replay driver.
//
// Model-graded scorers route every judgement through the `Judge` port. CI uses the cassette REPLAY
// driver: recorded verdicts loaded from a committed cassette, zero network, zero provider secret —
// the eval gate must be deterministic and offline. A LIVE judge (a real LLM) is INJECTED LOCALLY by
// the caller; this module never imports the `@caisson-sh/ai-kit` edition or any provider SDK
// (down-only: ai-evals is a base primitive). A local live run can be wrapped in `recordingJudge` to
// mint a fresh cassette, reviewed, then committed.
import { createHash } from "node:crypto";
import { z } from "zod";

export const JUDGE_VERDICTS = ["pass", "fail"] as const;

// A 100k-char ceiling on the evaluated output (the exact injection vector) — mirrors
// @caisson-sh/local-store MAX_TEXT; the largest plausible model response, not a hard product limit.
const MAX_OUTPUT = 100_000;

/** The request a model-grader hands the judge — never carries a secret or a provider handle. */
export const judgeRequestSchema = z
  .object({
    model: z.string().min(1).max(200),
    eval: z.string().min(1).max(200),
    scorer: z.string().min(1).max(200),
    caseId: z.string().min(1).max(200),
    input: z.unknown(),
    output: z.string().max(MAX_OUTPUT),
    criteria: z.string().max(4000).optional(),
  })
  .strict();
export type JudgeRequest = z.infer<typeof judgeRequestSchema>;

export const judgeVerdictSchema = z
  .object({
    verdict: z.enum(JUDGE_VERDICTS),
    score: z.number().min(0).max(1),
    rationale: z.string(),
  })
  .strict();
export type JudgeVerdict = z.infer<typeof judgeVerdictSchema>;

/** The model-judge port. The ONLY async grading surface; a deterministic grader never touches it. */
export interface Judge {
  readonly model: string;
  evaluate(req: JudgeRequest): Promise<JudgeVerdict>;
}

/** Deterministic canonical JSON serialization for request hashing (recursive key sort). */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        "judgeRequestDigest: non-finite number is not plain JSON",
      );
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new TypeError(
      `judgeRequestDigest: unsupported non-JSON value type "${typeof value}"`,
    );
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError(
      "judgeRequestDigest: input must contain only plain JSON objects (Date, Map, Set, and class instances are not supported)",
    );
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${entries.join(",")}}`;
}

/**
 * Content fingerprint binding a recorded cassette verdict to the exact eval, scorer, caseId,
 * input, output, and grading criteria. Any change to the graded answer, rubric criteria, input,
 * eval, or scorer changes the digest and forces a cassette miss instead of silently replaying a
 * stale pass.
 */
export function judgeRequestDigest(
  req: Pick<
    JudgeRequest,
    "eval" | "scorer" | "caseId" | "input" | "output" | "criteria"
  >,
): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        eval: req.eval,
        scorer: req.scorer,
        caseId: req.caseId,
        input: req.input ?? null,
        output: req.output,
        criteria: req.criteria ?? null,
      }),
    )
    .digest("hex");
}

export const cassetteEntrySchema = judgeVerdictSchema
  .extend({
    /** SHA-256 hex digest from {@link judgeRequestDigest} binding the verdict to the request content. */
    requestHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type CassetteEntry = z.infer<typeof cassetteEntrySchema>;

/** A recorded set of verdicts keyed by case id, for one `(eval, scorer)` pair. */
export const cassetteSchema = z
  .object({
    eval: z.string().min(1),
    scorer: z.string().min(1),
    model: z.string().min(1),
    responses: z.record(z.string(), cassetteEntrySchema),
  })
  .strict();
export type Cassette = z.infer<typeof cassetteSchema>;

/** Parse + validate raw cassette JSON at the load boundary (`.strict()`). */
export function parseCassette(raw: unknown): Cassette {
  if (
    raw !== null &&
    typeof raw === "object" &&
    "responses" in raw &&
    raw.responses !== null &&
    typeof raw.responses === "object" &&
    !Array.isArray(raw.responses)
  ) {
    for (const entry of Object.values(
      raw.responses as Record<string, unknown>,
    )) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        !("requestHash" in entry)
      ) {
        throw new Error(
          "This cassette was recorded before 0.6.0. Record it again with `recordingJudge`.",
        );
      }
    }
  }
  return cassetteSchema.parse(raw);
}

/**
 * REPLAY driver (the CI default). Returns the recorded verdict for `req` only when `eval`,
 * `scorer`, `caseId`, and the content digest (`requestHash` over input, output, and criteria) all
 * match. Fail-closed: any missing entry or content/criteria/scorer mismatch is a hard error, never
 * a silent stale pass. Re-record locally with `recordingJudge`.
 */
export function cassetteJudge(cassette: Cassette): Judge {
  const { responses, eval: evalName, scorer, model } = parseCassette(cassette);
  return {
    model,
    evaluate(req: JudgeRequest): Promise<JudgeVerdict> {
      if (req.eval !== evalName || req.scorer !== scorer) {
        return Promise.reject(
          new Error(
            `cassette mismatch: cassette is for (${evalName}/${scorer}) but request asked for (${req.eval}/${req.scorer})`,
          ),
        );
      }
      const hit = Object.hasOwn(responses, req.caseId)
        ? responses[req.caseId]
        : undefined;
      if (hit === undefined) {
        return Promise.reject(
          new Error(
            `cassette miss: no recorded verdict for case "${req.caseId}" (eval "${evalName}", scorer "${scorer}"). Re-record with a live judge under BLESS.`,
          ),
        );
      }
      const actualHash = judgeRequestDigest(req);
      if (hit.requestHash !== actualHash) {
        return Promise.reject(
          new Error(
            `cassette mismatch: recorded requestHash does not match current input/output/criteria for case "${req.caseId}" (eval "${evalName}", scorer "${scorer}"). Re-record with a live judge.`,
          ),
        );
      }
      return Promise.resolve({
        verdict: hit.verdict,
        score: hit.score,
        rationale: hit.rationale,
      });
    },
  };
}

/** The mutable sink a `recordingJudge` writes captured verdicts into (then serialized to a cassette). */
export interface CassetteSink {
  eval: string;
  scorer: string;
  model: string;
  responses: Record<string, CassetteEntry>;
}

/**
 * RECORDING wrapper around a LIVE judge (local only). Delegates to `live`, captures each verdict
 * along with its {@link judgeRequestDigest} into `sink.responses`, and returns it. Used to mint a
 * fresh cassette for review; never runs in CI.
 */
export function recordingJudge(live: Judge, sink: CassetteSink): Judge {
  return {
    model: live.model,
    async evaluate(req: JudgeRequest): Promise<JudgeVerdict> {
      // Compute the request digest BEFORE calling the paid live judge so non-plain-JSON inputs
      // fail fast without spending provider credits.
      const requestHash = judgeRequestDigest(req);
      const verdict = judgeVerdictSchema.parse(await live.evaluate(req));
      sink.responses[req.caseId] = {
        ...verdict,
        requestHash,
      };
      return verdict;
    },
  };
}
