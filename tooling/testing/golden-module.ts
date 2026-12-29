/**
 * Module golden-fixture contract: what a module's golden fixture is. The test runner and the bless
 * step live in the shared harness, which reads these descriptors. The gate runs them before
 * publishing and stops on a diff.
 *
 * A module's golden fixture = the serialized, DETERMINISTIC output the module produces for a fixed
 * input — e.g. a generated file set, an evidence-pack manifest, a composed config. It is committed
 * under the module's `golden` dir and re-blessed with `BLESS=1` when the output legitimately
 * changes.
 */

/** One golden case: a fixed input, the deterministic output, and where the golden is stored. */
export interface ModuleGoldenCase<I = unknown> {
  /** Stable case name (becomes the golden file/dir stem). */
  name: string;
  /** The fixed input — must be serializable + deterministic (no clocks, no randomness, no env). */
  input: I;
  /** Produce the output to compare against the committed golden. Must be pure for a given input. */
  produce: (input: I) => unknown | Promise<unknown>;
}

/** A module's full golden suite — what the manifest `golden` dir holds. */
export interface ModuleGolden {
  /** The module id this suite belongs to (matches the manifest `id`). */
  module: string;
  /** Dir holding the committed golden artifacts (relative to the module root). */
  goldenDir: string;
  cases: ModuleGoldenCase[];
}

/**
 * Declare a module's golden suite. The harness imports the result, runs each `produce`, and diffs
 * against `goldenDir`; `bun run gate` fails the publish on any diff. Determinism is the module
 * author's contract — the helper only shapes the descriptor.
 */
export function defineModuleGolden(suite: ModuleGolden): ModuleGolden {
  if (!suite.cases.length) {
    throw new Error(`module golden suite for ${suite.module} has no cases`);
  }
  return suite;
}
