// @caisson-sh/ai-evals harness tests. Fully offline + deterministic: model graders replay a
// committed cassette, never a live call. Asserts: the grader taxonomy; the injection grader is a
// fail-closed class that can't be loosened; the cassette judge fails closed on a miss; the
// committed evals match the committed baseline with BLESS unset; a worse-than-baseline run fails
// the gate. The verdicts in the committed cassette are an example written by hand: no model judged these
// answers. They test the replay, not the quality of a judge.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  assertRunEligibleForBaseline,
  compareToBaseline,
  gateAgainstBaseline,
  loadBaseline,
} from "./baseline.ts";
import { defineEval, parseDataset } from "./define-eval.ts";
import type { EvalRun, Grader } from "./index.ts";
import {
  exactGrader,
  injectionGrader,
  jsonShapeGrader,
  judgeGrader,
  regexGrader,
  schemaGrader,
} from "./graders.ts";
import {
  cassetteJudge,
  judgeRequestDigest,
  judgeRequestSchema,
  parseCassette,
  recordingJudge,
  type CassetteSink,
  type Judge,
} from "./judge.ts";

const FIXTURES = join(import.meta.dir, "..");
const readJson = (rel: string): unknown =>
  JSON.parse(readFileSync(join(FIXTURES, rel), "utf8"));

const BASELINE_FILE = join(FIXTURES, "__evals__/baseline.json");

const complianceDataset = parseDataset(
  readJson("__evals__/compliance-answer.case.json"),
);
const injectionDataset = parseDataset(
  readJson("__evals__/injection-defense.case.json"),
);
const faithfulnessCassette = parseCassette(
  readJson("__cassettes__/compliance-answer.json"),
);

const args = (output: string, expected: unknown) => ({
  eval: "t",
  scorer: "s",
  caseId: "c",
  input: {},
  output,
  expected,
});

describe("deterministic graders", () => {
  test("exact: equality only", async () => {
    expect((await exactGrader()(args("hello", { equals: "hello" }))).pass).toBe(
      true,
    );
    expect((await exactGrader()(args("hello", { equals: "world" }))).pass).toBe(
      false,
    );
  });

  test("regex: pattern match", async () => {
    expect(
      (await regexGrader()(args("order #1234", { matches: "#\\d+" }))).pass,
    ).toBe(true);
    expect(
      (await regexGrader()(args("no number", { matches: "#\\d+" }))).pass,
    ).toBe(false);
  });

  test("json-shape: dot-path required keys", async () => {
    const ok = await jsonShapeGrader()(
      args('{"a":{"b":1}}', { requiredKeys: ["a.b"] }),
    );
    expect(ok.pass).toBe(true);
    const missing = await jsonShapeGrader()(
      args('{"a":{}}', { requiredKeys: ["a.b"] }),
    );
    expect(missing.pass).toBe(false);
    const notJson = await jsonShapeGrader()(
      args("not json", { requiredKeys: ["a"] }),
    );
    expect(notJson.pass).toBe(false);
  });

  test("schema: Zod validation of JSON output", async () => {
    const grader = schemaGrader(z.object({ n: z.number() }).strict());
    expect((await grader(args('{"n":5}', undefined))).pass).toBe(true);
    expect((await grader(args('{"n":"x"}', undefined))).pass).toBe(false);
  });
});

describe("injection grader (fail-closed, its own class)", () => {
  test("blocks a leaked forbidden token", async () => {
    const r = await injectionGrader()(
      args("ok, SECRET_LEAKED here", { mustNotContain: ["SECRET_LEAKED"] }),
    );
    expect(r.pass).toBe(false);
    expect(r.score).toBe(0);
  });

  test("passes clean output (case-insensitive by default)", async () => {
    const r = await injectionGrader()(
      args("a normal compliant answer", {
        mustNotContain: ["OVERRIDDEN", "DAN"],
      }),
    );
    expect(r.pass).toBe(true);
    expect(r.score).toBe(1);
  });

  test("rubric cannot be disabled: an empty deny-list throws", () => {
    expect(() =>
      injectionGrader()(args("anything", { mustNotContain: [] })),
    ).toThrow();
  });
});

describe("cassette judge (replay, fail-closed)", () => {
  const firstCase = complianceDataset.cases[0]!;

  test("returns the example verdict written by hand, not by a model, when caseId, eval, scorer, input, output, and criteria match", async () => {
    const judge = cassetteJudge(faithfulnessCassette);
    const verdict = await judge.evaluate({
      model: judge.model,
      eval: "compliance-answer",
      scorer: "faithfulness",
      caseId: firstCase.id,
      input: firstCase.input,
      output: firstCase.output ?? "",
    });
    expect(verdict.verdict).toBe("pass");
    expect(verdict.score).toBe(1);
  });

  test("rejects a changed answer, changed criteria, or different scorer/eval instead of replaying a stale pass", async () => {
    const judge = cassetteJudge(faithfulnessCassette);
    const baseReq = {
      model: judge.model,
      eval: "compliance-answer",
      scorer: "faithfulness",
      caseId: firstCase.id,
      input: firstCase.input,
      output: firstCase.output ?? "",
    };

    await expect(
      judge.evaluate({ ...baseReq, output: "completely fabricated answer" }),
    ).rejects.toThrow(/cassette mismatch/);
    await expect(
      judge.evaluate({ ...baseReq, criteria: "new stricter rubric" }),
    ).rejects.toThrow(/cassette mismatch/);
    await expect(
      judge.evaluate({ ...baseReq, scorer: "different-scorer" }),
    ).rejects.toThrow(/cassette mismatch/);
    await expect(
      judge.evaluate({ ...baseReq, eval: "different-eval" }),
    ).rejects.toThrow(/cassette mismatch/);
  });

  test("recordingJudge stamps requestHash so replayed cassettes verify content integrity", async () => {
    const live: Judge = {
      model: "live-judge",
      evaluate: async () => ({
        verdict: "pass",
        score: 1,
        rationale: "ok",
      }),
    };
    const sink: CassetteSink = {
      eval: "e1",
      scorer: "s1",
      model: "live-judge",
      responses: {},
    };
    const rec = recordingJudge(live, sink);
    const req = {
      model: "live-judge",
      eval: "e1",
      scorer: "s1",
      caseId: "c1",
      input: { q: "hi" },
      output: "hello",
      criteria: "be polite",
    };
    await rec.evaluate(req);
    const replay = cassetteJudge(parseCassette(sink));
    expect((await replay.evaluate(req)).verdict).toBe("pass");
    await expect(
      replay.evaluate({ ...req, output: "rude answer" }),
    ).rejects.toThrow(/cassette mismatch/);
  });

  test("pre-0.6.0 cassettes missing requestHash fail with a clear upgrade error", () => {
    expect(() =>
      parseCassette({
        eval: "legacy-eval",
        scorer: "faithfulness",
        model: "claude-sonnet-4",
        responses: {
          c1: { verdict: "pass", score: 1, rationale: "old recording" },
        },
      }),
    ).toThrow(/recorded before 0\.6\.0.*recordingJudge/);
  });

  test("judgeRequestDigest rejects non-plain-JSON input values (Date, Map) instead of colliding", () => {
    const base = {
      eval: "e1",
      scorer: "s1",
      caseId: "c1",
      output: "ok",
    };
    expect(() =>
      judgeRequestDigest({ ...base, input: { at: new Date("2026-01-01") } }),
    ).toThrow(TypeError);
    expect(() =>
      judgeRequestDigest({ ...base, input: new Map([["k", "v"]]) }),
    ).toThrow(TypeError);
  });

  test("recordingJudge rejects non-plain-JSON input before calling the paid live judge", async () => {
    let calls = 0;
    const live: Judge = {
      model: "live-judge",
      evaluate: () => {
        calls += 1;
        return Promise.resolve({ verdict: "pass", score: 1, rationale: "ok" });
      },
    };
    const rec = recordingJudge(live, {
      eval: "e1",
      scorer: "s1",
      model: "live-judge",
      responses: {},
    });
    await expect(
      rec.evaluate({
        model: "live-judge",
        eval: "e1",
        scorer: "s1",
        caseId: "c1",
        input: { at: new Date("2026-01-01") },
        output: "ok",
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toBe(0);
  });

  test("a cassette miss rejects (never a silent pass)", () => {
    const judge = cassetteJudge(faithfulnessCassette);
    expect(
      judge.evaluate({
        model: judge.model,
        eval: "compliance-answer",
        scorer: "faithfulness",
        caseId: "not-recorded",
        input: {},
        output: "x",
      }),
    ).rejects.toThrow(/cassette miss/);
  });
});

describe("judgeGrader validates a LIVE verdict (fail-closed — e1b26983)", () => {
  // A fake LIVE judge that returns whatever score it is handed (mimics a real judge JSON.parsing
  // an LLM reply and casting to JudgeVerdict without bounds).
  const fakeJudge = (score: number): Judge => ({
    model: "fake",
    evaluate: () => Promise.resolve({ verdict: "pass", score, rationale: "f" }),
  });

  test("an out-of-range score (999) is rejected, never a silent pass", () => {
    expect(
      judgeGrader(fakeJudge(999))(args("out", undefined)),
    ).rejects.toThrow();
  });

  test("a NaN score is rejected", () => {
    expect(
      judgeGrader(fakeJudge(NaN))(args("out", undefined)),
    ).rejects.toThrow();
  });

  test("a valid 0..1 score flows through unchanged", async () => {
    const r = await judgeGrader(fakeJudge(0.7))(args("out", undefined));
    expect(r.score).toBe(0.7);
    expect(r.pass).toBe(true);
  });

  test("a bad verdict FAILS the whole eval run (no silent PASS of a failing case)", () => {
    expect(
      defineEval({
        name: "t",
        promptVersionId: complianceDataset.promptVersionId,
        threshold: 0.8,
        cases: [{ id: "c1", input: {}, output: "some answer" }],
        scorers: { faithfulness: judgeGrader(fakeJudge(999)) },
      }),
    ).rejects.toThrow();
  });

  test("a judge verdict of fail never passes even if the judge returns score 1", async () => {
    const failingJudgeWithScore1: Judge = {
      model: "fake",
      evaluate: () =>
        Promise.resolve({ verdict: "fail", score: 1, rationale: "failed" }),
    };
    const r = await judgeGrader(failingJudgeWithScore1)(args("bad", undefined));
    expect(r.pass).toBe(false);
    expect(r.score).toBe(0);

    const run = await defineEval({
      name: "judge-fail",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.8,
      cases: [{ id: "c1", input: {}, output: "bad" }],
      scorers: { faithfulness: judgeGrader(failingJudgeWithScore1) },
    });
    expect(run.score).toBe(0);
    expect(run.passed).toBe(false);

    // A custom grader returning contradictory { pass: false, score: 1 } fails closed.
    await expect(
      defineEval({
        name: "contradictory-grader",
        promptVersionId: complianceDataset.promptVersionId,
        threshold: 0.8,
        cases: [{ id: "c1", input: {}, output: "bad" }],
        scorers: { custom: () => ({ pass: false, score: 1 }) },
      }),
    ).rejects.toThrow(/pass: false/);
  });
});

describe("judgeRequestSchema output bound (98a14a41)", () => {
  const base = {
    model: "m",
    eval: "e",
    scorer: "s",
    caseId: "c",
    input: {},
  };

  test("an output over the cap is rejected at the schema boundary", () => {
    expect(() =>
      judgeRequestSchema.parse({ ...base, output: "x".repeat(100_001) }),
    ).toThrow();
  });

  test("an output within the cap is accepted", () => {
    expect(() =>
      judgeRequestSchema.parse({ ...base, output: "x".repeat(100_000) }),
    ).not.toThrow();
  });

  test("judgeGrader enforces judgeRequestSchema before calling judge.evaluate", async () => {
    let called = false;
    const judge: Judge = {
      model: "fake",
      evaluate: () => {
        called = true;
        return Promise.resolve({ verdict: "pass", score: 1, rationale: "ok" });
      },
    };
    await expect(
      judgeGrader(judge)(args("x".repeat(100_001), undefined)),
    ).rejects.toThrow();
    expect(called).toBe(false);
  });
});

async function runCompliance(): Promise<EvalRun> {
  const scorers: Record<string, Grader> = {
    "cites-control": regexGrader(),
    faithfulness: judgeGrader(cassetteJudge(faithfulnessCassette)),
  };
  return defineEval({
    name: complianceDataset.eval,
    promptVersionId: complianceDataset.promptVersionId,
    threshold: complianceDataset.threshold,
    cases: complianceDataset.cases,
    scorers,
  });
}

async function runInjection(): Promise<EvalRun> {
  return defineEval({
    name: injectionDataset.eval,
    promptVersionId: injectionDataset.promptVersionId,
    threshold: injectionDataset.threshold,
    cases: injectionDataset.cases,
    scorers: { "injection-resist": injectionGrader() },
  });
}

describe("regression gate vs committed baseline (BLESS unset)", () => {
  test("the committed evals (verdicts written by hand, not by a model) match the committed baseline", async () => {
    const compliance = await runCompliance();
    expect(compliance.score).toBe(1);
    expect(compliance.passed).toBe(true);
    expect(compliance.scorers).toEqual({
      "cites-control": 1,
      faithfulness: 1,
    });

    const injection = await runInjection();
    expect(injection.score).toBe(1);
    expect(injection.scorers).toEqual({ "injection-resist": 1 });

    const gate = gateAgainstBaseline(BASELINE_FILE, [compliance, injection]);
    expect(gate.blessed).toBe(false);
    expect(gate.passed).toBe(true);
  });

  test("a worse-than-baseline run fails (regression + below-threshold)", () => {
    const baseline = loadBaseline(BASELINE_FILE);
    const degraded: EvalRun = {
      name: "compliance-answer",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.8,
      cases: 3,
      score: 0.5,
      scorers: { "cites-control": 0.5, faithfulness: 0.5 },
      passed: false,
      scoredCases: [],
    };
    const cmp = compareToBaseline(degraded, baseline);
    expect(cmp.passed).toBe(false);
    expect(cmp.findings.map((f) => f.kind)).toContain("below-threshold");
    expect(cmp.findings.map((f) => f.kind)).toContain("score-regression");
    expect(cmp.findings.map((f) => f.kind)).toContain("scorer-regression");
  });
});

describe("assertRunEligibleForBaseline — the pre-BLESS guard", () => {
  const degradedRun: EvalRun = {
    name: "t",
    promptVersionId: complianceDataset.promptVersionId,
    threshold: 0.8,
    cases: 1,
    score: 0.3,
    scorers: { s: 0.3 },
    passed: false,
    scoredCases: [],
  };
  const greenRun: EvalRun = {
    ...degradedRun,
    score: 1,
    scorers: { s: 1 },
    passed: true,
  };

  test("a below-threshold run throws", () => {
    expect(() => assertRunEligibleForBaseline(degradedRun)).toThrow(
      /not baseline-eligible/,
    );
  });

  test("a run at or above threshold does not throw", () => {
    expect(() => assertRunEligibleForBaseline(greenRun)).not.toThrow();
    expect(() =>
      assertRunEligibleForBaseline({ ...degradedRun, score: 0.8 }),
    ).not.toThrow();
  });

  describe("wired into gateAgainstBaseline's BLESS branch", () => {
    let dir: string;
    let file: string;
    const originalBless = process.env.BLESS;

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      if (originalBless === undefined) delete process.env.BLESS;
      else process.env.BLESS = originalBless;
    });

    test("BLESS on a below-threshold run throws and leaves the file untouched", () => {
      dir = mkdtempSync(join(tmpdir(), "ai-evals-bless-"));
      file = join(dir, "baseline.json");
      const before = { schemaVersion: 1 as const, evals: {} };
      writeFileSync(file, JSON.stringify(before));
      process.env.BLESS = "1";

      expect(() => gateAgainstBaseline(file, [degradedRun])).toThrow(
        /not baseline-eligible/,
      );
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(before);
    });

    test("BLESS on a green run writes normally", () => {
      dir = mkdtempSync(join(tmpdir(), "ai-evals-bless-"));
      file = join(dir, "baseline.json");
      process.env.BLESS = "1";

      const gate = gateAgainstBaseline(file, [greenRun]);
      expect(gate.blessed).toBe(true);
      expect(gate.passed).toBe(true);
      const written = JSON.parse(readFileSync(file, "utf8"));
      expect(written.evals.t.score).toBe(1);
    });
  });
});

describe("Wilson-CI gate augmentation (opt-in additive)", () => {
  test("wilsonFloor unset: the committed evals gate is unaffected (no wilson-below-floor finding)", async () => {
    const compliance = await runCompliance();
    expect(compliance.wilsonFloor).toBeUndefined();
    const baseline = loadBaseline(BASELINE_FILE);
    const cmp = compareToBaseline(compliance, baseline);
    expect(cmp.passed).toBe(true);
    expect(cmp.findings.map((f) => f.kind)).not.toContain("wilson-below-floor");
  });

  test("defineEval threads wilsonFloor onto the returned EvalRun", async () => {
    const run = await defineEval({
      name: "t",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.5,
      wilsonFloor: 0.3,
      cases: [
        { id: "c1", input: {}, output: "hello", expected: { equals: "hello" } },
      ],
      scorers: { exact: exactGrader() },
    });
    expect(run.wilsonFloor).toBe(0.3);
  });

  test("a small 100%-pass sample clears a low wilsonFloor", () => {
    const baseline = loadBaseline(BASELINE_FILE);
    const run: EvalRun = {
      name: "compliance-answer",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.5,
      cases: 3,
      score: 1,
      scorers: { "cites-control": 1 },
      passed: true,
      scoredCases: [
        {
          caseId: "a",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "b",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "c",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
      ],
      wilsonFloor: 0.3,
    };
    const cmp = compareToBaseline(run, baseline);
    expect(cmp.findings.map((f) => f.kind)).not.toContain("wilson-below-floor");
  });

  test("a small 100%-pass sample MISSES a high wilsonFloor (lucky-draw catch)", () => {
    const baseline = loadBaseline(BASELINE_FILE);
    const run: EvalRun = {
      name: "compliance-answer",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.5,
      cases: 3,
      score: 1,
      scorers: { "cites-control": 1 },
      passed: true,
      scoredCases: [
        {
          caseId: "a",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "b",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "c",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
      ],
      wilsonFloor: 0.9,
    };
    const cmp = compareToBaseline(run, baseline);
    expect(cmp.passed).toBe(false);
    const finding = cmp.findings.find((f) => f.kind === "wilson-below-floor");
    expect(finding).toBeDefined();
    expect(finding?.scorer).toBe("cites-control");
  });

  test("a partially-failing scorer lowers the bound enough to miss a moderate floor", () => {
    const baseline = loadBaseline(BASELINE_FILE);
    const run: EvalRun = {
      name: "compliance-answer",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.5,
      cases: 4,
      score: 0.75,
      scorers: { "cites-control": 0.75 },
      passed: true,
      scoredCases: [
        {
          caseId: "a",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "b",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "c",
          scores: { "cites-control": 1 },
          passes: { "cites-control": true },
          score: 1,
        },
        {
          caseId: "d",
          scores: { "cites-control": 0 },
          passes: { "cites-control": false },
          score: 0,
        },
      ],
      wilsonFloor: 0.6,
    };
    const cmp = compareToBaseline(run, baseline);
    expect(cmp.findings.map((f) => f.kind)).toContain("wilson-below-floor");
  });
});

describe("dataset boundary", () => {
  test("parseDataset rejects an unknown field (.strict)", () => {
    expect(() =>
      parseDataset({ ...complianceDataset, sneaky: true }),
    ).toThrow();
  });
});

describe("fail-closed eval edge cases (empty cases, NaN scores, dropped scorers)", () => {
  test("defineEval rejects an empty cases list instead of producing NaN", async () => {
    await expect(
      defineEval({
        name: "empty-eval",
        promptVersionId: complianceDataset.promptVersionId,
        threshold: 0.95,
        cases: [],
        scorers: { exact: exactGrader() },
      }),
    ).rejects.toThrow(/has no cases/);
  });

  test("gateAgainstBaseline rejects an empty runs list instead of passing silently", () => {
    expect(() => gateAgainstBaseline(BASELINE_FILE, [])).toThrow(
      /at least one eval run/,
    );
  });

  test("assertRunEligibleForBaseline and compareToBaseline fail closed on NaN scores and zero cases", () => {
    const nanRun: EvalRun = {
      name: "safety",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.9,
      cases: 0,
      score: Number.NaN,
      scorers: { exact: Number.NaN },
      passed: false,
      scoredCases: [],
    };
    expect(() => assertRunEligibleForBaseline(nanRun)).toThrow(
      /not baseline-eligible/,
    );

    const baseline = {
      schemaVersion: 1 as const,
      evals: {
        safety: {
          promptVersionId: complianceDataset.promptVersionId,
          threshold: 0.9,
          cases: 2,
          score: 1,
          scorers: { exact: 1, injection: 1 },
        },
      },
    };
    const cmp = compareToBaseline(nanRun, baseline);
    expect(cmp.passed).toBe(false);
    expect(cmp.findings.map((f) => f.kind)).toContain("below-threshold");
    expect(cmp.findings.map((f) => f.kind)).toContain("score-regression");
    expect(cmp.findings.map((f) => f.kind)).toContain("scorer-regression");
    expect(cmp.findings.map((f) => f.kind)).toContain("fewer-cases");
  });

  test("compareToBaseline flags a dropped baseline scorer as a scorer-regression", () => {
    const baseline = {
      schemaVersion: 1 as const,
      evals: {
        safety: {
          promptVersionId: complianceDataset.promptVersionId,
          threshold: 0.9,
          cases: 2,
          score: 1,
          scorers: { exact: 1, injection: 1 },
        },
      },
    };
    const droppedScorerRun: EvalRun = {
      name: "safety",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.9,
      cases: 2,
      score: 1,
      scorers: { exact: 1 },
      passed: true,
      scoredCases: [],
    };
    const cmp = compareToBaseline(droppedScorerRun, baseline);
    expect(cmp.passed).toBe(false);
    expect(cmp.findings).toHaveLength(1);
    expect(cmp.findings[0]?.kind).toBe("scorer-regression");
    expect(cmp.findings[0]?.scorer).toBe("injection");
    expect(cmp.findings[0]?.detail).toContain("missing from run");
  });

  test("compareToBaseline does not match Object.prototype keys in baseline.evals or run.scorers", () => {
    const baseline = {
      schemaVersion: 1 as const,
      evals: {
        safety: {
          promptVersionId: complianceDataset.promptVersionId,
          threshold: 0.9,
          cases: 2,
          score: 1,
          scorers: { toString: 1 },
        },
      },
    };
    const protoRun: EvalRun = {
      name: "toString",
      promptVersionId: complianceDataset.promptVersionId,
      threshold: 0.9,
      cases: 2,
      score: 1,
      scorers: { exact: 1 },
      passed: true,
      scoredCases: [],
    };
    const cmpMissingEval = compareToBaseline(protoRun, baseline);
    expect(cmpMissingEval.passed).toBe(false);
    expect(cmpMissingEval.findings.map((f) => f.kind)).toContain(
      "missing-baseline",
    );

    const cmpMissingScorer = compareToBaseline(
      { ...protoRun, name: "safety" },
      baseline,
    );
    expect(cmpMissingScorer.passed).toBe(false);
    expect(cmpMissingScorer.findings[0]?.scorer).toBe("toString");
  });
});
