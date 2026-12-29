// Copy the current source files into the /demo page's manifest.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEMO_EXCERPTS } from "../../apps/site/lib/demo-excerpts/manifest.ts";

const ROOT = join(import.meta.dir, "..", "..");
const MANIFEST = join(ROOT, "apps/site/lib/demo-excerpts/manifest.ts");

const text = readFileSync(MANIFEST, "utf8");
const head = text.slice(0, text.indexOf("export const DEMO_EXCERPTS"));
const entries = DEMO_EXCERPTS.map((entry) => ({
  ...entry,
  content: readFileSync(join(ROOT, entry.sourcePath), "utf8"),
}));
writeFileSync(
  MANIFEST,
  `${head}export const DEMO_EXCERPTS: readonly DemoExcerptEntry[] = ${JSON.stringify(entries, null, 2)};\n`,
);
