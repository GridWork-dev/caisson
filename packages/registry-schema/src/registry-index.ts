/**
 * Module catalog schema — the index the CLI and the MCP server validate a selection against.
 * `@caisson-sh/cli` derives it at build time from the workspace packages (name and version from
 * each package.json, the rest from its manifest); it is never hand-edited.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { ModuleManifest } from "./module-manifest.ts";

const MODULE_ID_RE = /^@caisson-sh\/[a-z0-9-]+$/;
const semver = z
  .string()
  .regex(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    "must be semver",
  );

/** Branded id — only minted after a regex check, so a raw string can't masquerade as validated. */
export type ModuleId = string & { readonly __moduleId: unique symbol };

export const RegistryVersion = z
  .object({
    version: semver,
    manifest: ModuleManifest,
    /** ISO 8601 publish time. Optional: a catalog derived from the workspace has none. */
    publishedAt: z.string().datetime().optional(),
    /**
     * Provenance of the gate run that admitted this version, "<ci-run-id>@<commit-sha>". It
     * records provenance, it is not the access control. Optional: a catalog derived from the
     * workspace has none.
     */
    gateAttestation: z.string().min(1).optional(),
  })
  .strict();

export const RegistryModuleEntry = z
  .object({
    id: z.string().regex(MODULE_ID_RE),
    latest: semver,
    versions: z.array(RegistryVersion).min(1),
  })
  .strict()
  .superRefine((entry, ctx) => {
    const versions = new Set<string>();
    for (const [i, release] of entry.versions.entries()) {
      if (
        release.manifest.id !== entry.id ||
        release.manifest.version !== release.version
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["versions", i, "manifest"],
          message:
            "Manifest identity must match the enclosing module and version",
        });
      }
      if (versions.has(release.version)) {
        ctx.addIssue({
          code: "custom",
          path: ["versions", i, "version"],
          message: "Duplicate release version",
        });
      }
      versions.add(release.version);
    }
    if (!versions.has(entry.latest)) {
      ctx.addIssue({
        code: "custom",
        path: ["latest"],
        message: "Latest version is missing from versions",
      });
    }
  });

export const RegistryIndex = z
  .object({
    schemaVersion: z.literal(1),
    modules: z.array(RegistryModuleEntry),
  })
  .strict()
  .superRefine((index, ctx) => {
    const ids = new Set<string>();
    for (const [i, entry] of index.modules.entries()) {
      if (ids.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["modules", i, "id"],
          message: "Duplicate module id",
        });
      }
      ids.add(entry.id);
    }
  });

export type RegistryIndex = z.infer<typeof RegistryIndex>;

/** Parse-or-throw. The ONLY sanctioned way to obtain a RegistryIndex — never `JSON.parse(...) as`. */
export function loadRegistryIndex(raw: unknown): RegistryIndex {
  return RegistryIndex.parse(raw);
}

/**
 * Read + parse an on-disk catalog file. Parse-or-throw: a file with the wrong shape raises. The
 * content is not authenticated. The single sanctioned file read path for `create-caisson` + the
 * MCP server.
 */
export function loadRegistryIndexFromFile(path: string): RegistryIndex {
  return loadRegistryIndex(JSON.parse(readFileSync(path, "utf8")));
}

/** The set of generatable module ids. */
export function moduleAllowlist(index: RegistryIndex): Set<string> {
  return new Set(index.modules.map((m) => m.id));
}

/**
 * Validate a caller-supplied module id against the catalog BEFORE any path construction or
 * subprocess. Re-asserts the slug regex as defense-in-depth (do not trust the index shape alone),
 * then narrows to the branded ModuleId.
 */
export function assertKnownModule(
  index: RegistryIndex,
  id: string,
): asserts id is ModuleId {
  if (!MODULE_ID_RE.test(id)) {
    throw new Error(
      `malformed module id (failed @caisson-sh/<slug>): ${JSON.stringify(id)}`,
    );
  }
  if (!moduleAllowlist(index).has(id)) {
    throw new Error(
      `unknown module id (not in the module catalog): ${JSON.stringify(id)}`,
    );
  }
}

/**
 * Validate a caller-supplied VERSION against that module's catalog versions BEFORE it reaches a
 * path/exec arg (the catalog must cover the version, not just the id; a raw version string is a
 * path-traversal surface otherwise).
 */
export function assertKnownVersion(
  index: RegistryIndex,
  id: string,
  version: string,
): void {
  assertKnownModule(index, id);
  const entry = index.modules.find((m) => m.id === id);
  if (!entry || !entry.versions.some((v) => v.version === version)) {
    throw new Error(`unknown version for ${id}: ${JSON.stringify(version)}`);
  }
}
