import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./is-main.ts";

test.skipIf(process.platform === "win32")(
  "older runtimes recognize a bin invoked through a link",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "caisson-old-node-"));
    const argv = process.argv;
    try {
      const entry = join(scratch, "cli.js");
      const link = join(scratch, "create-caisson");
      writeFileSync(entry, "");
      symlinkSync(entry, link);
      process.argv = [process.execPath, link];
      expect(isMainModule({ url: pathToFileURL(entry).href })).toBe(true);
      expect(
        isMainModule({ main: false, url: pathToFileURL(entry).href }),
      ).toBe(false);
    } finally {
      process.argv = argv;
      rmSync(scratch, { recursive: true, force: true });
    }
  },
);
