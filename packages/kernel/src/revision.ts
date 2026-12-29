// The serving revision: which commit the running process was built from.
//
// WHY THIS EXISTS: without it, "which code is running" can only be guessed from how a route behaves.
// A response header answers it in one request.
//
// HOW IT ARRIVES: some hosts build from an uploaded folder and have no git commit to report. So the
// deploy step writes the commit hash into `.caisson-revision` at the repository root, and the server
// reads that file. A build without the file (a local `docker build`, a test, a dev server) reports
// `unknown`, which is true, rather than a guess.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Response header carrying the serving revision. Lower-case: it is compared against
 *  `Headers.get()` output, which normalizes, and written into plain object literals that do not. */
export const REVISION_HEADER = "x-caisson-revision";

/** Reported when the carrier file is absent, unreadable, or does not hold a full commit sha. */
export const UNKNOWN_REVISION = "unknown";

/** The file at the repository root that the deploy step writes. */
export const REVISION_FILENAME = ".caisson-revision";

/** A full 40-char lowercase hex commit sha, and nothing else. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/**
 * Parse the carrier's contents. Anything that is not a full commit sha — the committed `unknown`
 * placeholder, an empty file, a truncated write, a stray editor newline around junk — collapses to
 * `UNKNOWN_REVISION`. Deliberately strict: a header that reports a half-written or non-sha value is
 * worse than one that admits it does not know, because the whole point is that a reader can trust
 * it without cross-checking. `null` means the file could not be read at all.
 */
export function parseRevision(raw: string | null): string {
  if (raw === null) return UNKNOWN_REVISION;
  const trimmed = raw.trim();
  return COMMIT_SHA.test(trimmed) ? trimmed : UNKNOWN_REVISION;
}

/**
 * Where to look for the carrier. `CAISSON_REVISION_PATH` wins when set, mirroring the
 * `CAISSON_REGISTRY_INDEX_PATH` convention this repo already uses for the same reason: a Next
 * `standalone` server runs `process.chdir(__dirname)` on boot, so its cwd is `/app/apps/<name>`
 * and a cwd-relative lookup would miss a repo-root file. A service that runs in the repo root needs
 * no override.
 */
export function revisionFilePath(
  environment: Record<string, string | undefined>,
  cwd: string,
): string {
  const override = environment.CAISSON_REVISION_PATH?.trim();
  return override !== undefined && override !== ""
    ? override
    : join(cwd, REVISION_FILENAME);
}

/**
 * Read the carrier once. Exported for tests; production callers want the memoized
 * `servingRevision()` below.
 */
export function readRevision(
  environment: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  try {
    return parseRevision(
      readFileSync(revisionFilePath(environment, cwd), "utf8"),
    );
  } catch {
    // A missing or unreadable carrier is a normal state (local build, test run) — never an error
    // worth failing a response over. The header simply reports `unknown`.
    return UNKNOWN_REVISION;
  }
}

let memoized: string | undefined;

/**
 * The serving revision for this process. Memoized: the answer cannot change for the lifetime of a
 * process, and this is called on every response.
 */
export function servingRevision(): string {
  memoized ??= readRevision();
  return memoized;
}

/** Test-only: drop the memoized value so a following `servingRevision()` re-reads. */
export function resetServingRevisionCache(): void {
  memoized = undefined;
}
