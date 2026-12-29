# Changelog of @caisson-sh/ai-evals

## 0.6.0 (not released yet)

- Bind recorded judge verdicts to the evaluated input, output, and criteria, and refuse invalid eval runs and trajectories.
- Recorded cassette entries now require a SHA-256 `requestHash` covering eval, scorer, case id, plain-JSON input, output, and criteria. Cassettes recorded before 0.6.0 throw a clear message directing you to record again. Non-plain-JSON inputs (`Date`, `Map`, `Set`) are rejected before calling a live judge.
- `defineEval` refuses empty `cases`, scores outside 0 to 1 (including `NaN`), and a `pass: false` result with score 1 or higher. A judge `fail` verdict always scores 0. `judgeGrader` enforces the 100,000-character output limit in `judgeRequestSchema`.
- `gateAgainstBaseline` refuses an empty `runs` list, `NaN` scores, and baseline graders missing from a run. `mergeIntoBaseline` validates before writing.
- `trajectoryApprovalComplianceGrader` flags gated tool calls that ran before approval (`approval.seq > result.seq`), and `parseFixture` checks `TrajectoryFixture` fields and credit integers strictly.

What to do:

- Record model-judge cassettes again with `recordingJudge`.
- Give each eval at least one case.
- Bring custom grader scores into the 0 to 1 range, and pass only plain JSON values as case inputs to model judges.
- When a grader returns `pass: false`, give a score below 1.
- After removing a grader on purpose, run your eval once with the environment variable `BLESS=1`. This rewrites your baseline file.

Earlier versions: see the changelog inside the package on npm.
