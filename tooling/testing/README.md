# @caisson-sh/testing

Test helpers for this repository. Not published.

- `matchGolden` compares a value with a committed file under `__golden__/`, byte for byte. Run the
  test with `BLESS=1` to write the file again, then read the diff.
- `golden-module.ts` describes a package's own golden cases, which the standards gate runs. The
  output must not depend on the clock, on randomness or on the environment.
- `pg.ts` starts an in-process Postgres (PGlite), so the integration tests need no Docker and no
  database service.
- `render.ts` and `axe.ts` render React components to a DOM and run accessibility checks on them.
