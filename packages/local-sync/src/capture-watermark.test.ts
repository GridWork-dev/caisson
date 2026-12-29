import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangesetLog } from "./changeset.ts";

test("capture never advances the watermark beyond its emitted snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "capture-watermark-"));
  try {
    const path = join(dir, "sync.sqlite");
    using reader = new Database(path);
    using writer = new Database(path);
    const incoming = ChangesetLog.open(reader, "tenant");
    const outgoing = ChangesetLog.open(writer, "tenant");
    outgoing.recordDelete("docs", "first");

    // Insert a concurrent commit at the old gap between the row read and the MAX read.
    const prepare = reader.prepare.bind(reader);
    let wroteSecond = false;
    function recordSecond(): void {
      if (wroteSecond) return;
      outgoing.recordDelete("docs", "second");
      wroteSecond = true;
    }
    Object.defineProperty(reader, "prepare", {
      value: (sql: string) => {
        if (sql.includes("MAX(seq)")) recordSecond();
        return prepare(sql);
      },
    });

    const first = incoming.capture(0);
    recordSecond();
    const second = incoming.capture(first.until);
    expect(first.until).toBe(1);
    expect([...first.entries, ...second.entries].map(({ pk }) => pk)).toEqual([
      "first",
      "second",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
