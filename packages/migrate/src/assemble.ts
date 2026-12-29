// The compose-time migration ASSEMBLER. The kernel owns the PURE merge algorithm
// (`assembleMigrations` — topo-order by the dep DAG, renumber into one `NNNN_*.sql` sequence, one
// `schema_version` checksum ledger over the merged set). This is the IO half: it reads each
// selected package's on-disk `migrations/NNNN_*.sql`, feeds the bytes to the kernel algo, and emits
// the merged renumbered sequence + the single ledger as a generated-app file set. The runner that
// APPLIES the sequence lives alongside it (`./runner.ts`). This package is the ONE home for the
// assembler + runner; `@caisson-sh/cli` and `@caisson-sh/compliance` import them, never copy them.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  type MigrationAssembly,
  type MigrationFile,
  type PackageMigrations,
  assembleMigrations,
  assembleMigrationsWithPinnedPrefix,
} from "@caisson-sh/kernel/node";
import type { PinnedMigrationIdentity } from "@caisson-sh/kernel";
import type { EmittedFile, EmittedFileSet } from "./emit.ts";

/** A forward-only package migration on disk: `NNNN_<name>.sql`. */
const MIGRATION_FILE = /^\d+_.+\.sql$/;

/** Where the emitted ledger lands in the generated app. It is a record only: the runner does not
 * read it. */
const LEDGER_PATH = "migrations/schema_version.json";

/** A package selected into a generated app: its slug, its root dir, and its in-set (down-only) deps. */
export interface SelectedPackage {
  readonly slug: string;
  /** Path to the package root; reads `migrations/` or the published `src/migrations/` layout. */
  readonly dir: string;
  /** Other SELECTED package slugs this one depends on (down-only). Out-of-set deps impose no order. */
  readonly dependsOn: readonly string[];
}

/**
 * Read forward-only migrations from `migrations/` or `src/migrations/`. Only `NNNN_*.sql` entries are
 * read (anything else is ignored); a package with no `migrations/` dir legitimately contributes
 * none. The SQL bytes are passed through verbatim so the kernel checksum is over the on-disk
 * content; the kernel algo re-validates names + re-sorts, so the read order here is not load-bearing.
 */
export function readPackageMigrations(pkg: SelectedPackage): PackageMigrations {
  if (!statSync(pkg.dir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ConfigError("migration package directory does not exist", {
      package: pkg.slug,
      directory: pkg.dir,
    });
  }
  const conventional = join(pkg.dir, "migrations");
  const dir = existsSync(conventional)
    ? conventional
    : join(pkg.dir, "src", "migrations");
  const migrations: MigrationFile[] = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => MIGRATION_FILE.test(name))
        .sort()
        .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }))
    : [];
  return { slug: pkg.slug, dependsOn: pkg.dependsOn, migrations };
}

/**
 * Read every selected package's on-disk migrations and merge them via the kernel algo: ONE
 * deterministic renumbered sequence + ONE `schema_version` checksum ledger. Deterministic given
 * fixed inputs (the kernel merge is pure) — a re-run is byte-identical.
 * When extending a deployment, pass the released file’s ledger as `releasedPrefix`.
 * For older files without source identities, reassemble the previous release and pass its sequence.
 */
export function assembleSelected(
  packages: readonly SelectedPackage[],
  releasedPrefix?: readonly PinnedMigrationIdentity[],
): MigrationAssembly {
  const discovered = packages.map(readPackageMigrations);
  return releasedPrefix === undefined
    ? assembleMigrations(discovered)
    : assembleMigrationsWithPinnedPrefix(discovered, releasedPrefix);
}

/**
 * Emit an assembled result as the generated app's file set: one renumbered `migrations/NNNN_*.sql`
 * per merged migration + one `migrations/schema_version.json` ledger (the single checksum chain +
 * head the runner records against). Pure + path-sorted → golden-able.
 */
export function emitMigrationFileSet(
  assembly: MigrationAssembly,
): EmittedFileSet {
  const files: EmittedFile[] = assembly.sequence.map((m) => ({
    path: `migrations/${m.filename}`,
    content: m.sql,
  }));
  files.push({
    path: LEDGER_PATH,
    content: `${JSON.stringify(
      {
        schemaVersion: assembly.schemaVersion,
        ledger: assembly.sequence.map(
          ({ seq, filename, checksum, sourcePackage, sourceName }) => ({
            version: seq,
            filename,
            checksum,
            sourcePackage,
            sourceName,
          }),
        ),
      },
      null,
      2,
    )}\n`,
  });
  return [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
}
