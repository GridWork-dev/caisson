import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Keep bin entry detection usable with released dependencies and older versions of Node. */
export function isMainModule(meta: {
  readonly main?: boolean;
  readonly url: string;
}): boolean {
  if (typeof meta.main === "boolean") return meta.main;
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    // Resolve both paths because package managers invoke bins through symlinks.
    return realpathSync(entry) === realpathSync(fileURLToPath(meta.url));
  } catch {
    return false;
  }
}
