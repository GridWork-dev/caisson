/**
 * Pure structured-diff behind DiffViewer — line-based text diff (LCS) and JSON key-path diff. No
 * React, no dependency. Redaction uses the shared mask for the values in the result, and
 * compares the originals cryptographically to report whether a masked value changed.
 */

import {
  copyJsonData,
  isRedactedKey,
  REDACTED,
  redactValue,
  shownKeys,
} from "./redact.ts";

export type LineOp = "same" | "add" | "remove";

export interface LineChange {
  op: LineOp;
  text: string;
  /** 1-based line number in the before text (absent on an added line). */
  beforeLine?: number;
  /** 1-based line number in the after text (absent on a removed line). */
  afterLine?: number;
}

/**
 * Line-based diff of `before` vs `after` via a longest-common-subsequence backtrack. Common lines are
 * `same`; the rest are `remove` (from before) then `add` (from after), in source order.
 *
 * O(n·m) DP table, capped at ~4M cells (≈2k×2k lines) — past that it degrades to a naive
 * all-remove/all-add diff instead of allocating unboundedly; swap for Myers if huge mostly-similar
 * inputs ever need a real diff.
 */
export function diffLines(before: string, after: string): LineChange[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  if ((n + 1) * (m + 1) > 4_000_000) {
    return [
      ...a.map<LineChange>((text, i) => ({
        op: "remove",
        text,
        beforeLine: i + 1,
      })),
      ...b.map<LineChange>((text, j) => ({
        op: "add",
        text,
        afterLine: j + 1,
      })),
    ];
  }
  // lcs[i][j] = LCS length of a[i..] and b[j..].
  const lcs: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] =
        a[i] === b[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({
        op: "same",
        text: a[i]!,
        beforeLine: i + 1,
        afterLine: j + 1,
      });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ op: "remove", text: a[i]!, beforeLine: i + 1 });
      i++;
    } else {
      out.push({ op: "add", text: b[j]!, afterLine: j + 1 });
      j++;
    }
  }
  for (; i < n; i++) out.push({ op: "remove", text: a[i]!, beforeLine: i + 1 });
  for (; j < m; j++) out.push({ op: "add", text: b[j]!, afterLine: j + 1 });
  return out;
}

export type JsonChangeKind = "added" | "removed" | "changed";

export interface JsonChange {
  /** Dotted/bracketed path from the root, e.g. `$.user.name` or `$.items[0]`. */
  path: string;
  kind: JsonChangeKind;
  /** Present for `removed` and `changed`. Already redaction-masked when `redactKeys` was supplied. */
  before?: unknown;
  /** Present for `added` and `changed`. Already redaction-masked when `redactKeys` was supplied. */
  after?: unknown;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return (
      ka.length === kb.length &&
      ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

function walk(
  before: unknown,
  after: unknown,
  path: string,
  out: JsonChange[],
): void {
  if (deepEqual(before, after)) return;
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of keys) {
      walk(
        Object.hasOwn(before, k) ? before[k] : undefined,
        Object.hasOwn(after, k) ? after[k] : undefined,
        `${path}.${k}`,
        out,
      );
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const len = Math.max(before.length, after.length);
    for (let i = 0; i < len; i++)
      walk(before[i], after[i], `${path}[${i}]`, out);
    return;
  }
  if (before === undefined) out.push({ path, kind: "added", after });
  else if (after === undefined) out.push({ path, kind: "removed", before });
  else out.push({ path, kind: "changed", before, after });
}

interface MaskedPair {
  path: string;
  before: unknown;
  after: unknown;
  mask: string;
}

function* maskedPairs(
  before: unknown,
  after: unknown,
  path: string,
  keys: ReadonlySet<string>,
): Generator<MaskedPair> {
  if (isPlainObject(before) && isPlainObject(after)) {
    for (const [key, name] of shownKeys(before)) {
      if (!Object.hasOwn(after, key)) continue;
      const childPath = `${path}.${name}`;
      if (isRedactedKey(key, keys)) {
        yield {
          path: childPath,
          before: before[key],
          after: after[key],
          mask: REDACTED,
        };
      } else {
        yield* maskedPairs(before[key], after[key], childPath, keys);
      }
    }
  } else if (Array.isArray(before) && Array.isArray(after)) {
    for (let i = 0; i < Math.min(before.length, after.length); i += 1) {
      yield* maskedPairs(before[i], after[i], `${path}[${i}]`, keys);
    }
  } else if (typeof before === "string" && typeof after === "string") {
    const mask = redactValue(before, keys);
    if (
      typeof mask === "string" &&
      mask.includes("[REDACTED]") &&
      mask === redactValue(after, keys)
    ) {
      yield { path, before, after, mask };
    }
  }
}

function encodeJson(value: unknown): Uint8Array<ArrayBuffer> {
  const sorted = JSON.stringify(
    [value !== undefined, value],
    (_, entry: unknown) =>
      isPlainObject(entry)
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((key) => [key, entry[key]]),
          )
        : entry,
  );
  return new TextEncoder().encode(sorted);
}

async function diffMaskedJson(
  before: unknown,
  after: unknown,
  keys: ReadonlySet<string>,
): Promise<JsonChange[]> {
  const changes = diffJson(redactValue(before, keys), redactValue(after, keys));
  const subtle = globalThis.crypto?.subtle;
  let key: CryptoKey | undefined;
  for (const pair of maskedPairs(
    copyJsonData(before),
    copyJsonData(after),
    "$",
    keys,
  )) {
    if (!subtle)
      throw new Error(
        "Masked comparison requires Web Crypto in a secure context.",
      );
    key ??= await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    const tag = await subtle.sign("HMAC", key, encodeJson(pair.before));
    if (!(await subtle.verify("HMAC", key, tag, encodeJson(pair.after)))) {
      changes.push({
        path: pair.path,
        kind: "changed",
        before: pair.mask,
        after: pair.mask,
      });
    }
  }
  return changes;
}

/** With masking enabled, await the diff so Web Crypto can compare masked values. */
export function diffJson(
  before: unknown,
  after: unknown,
  redactKeys?: undefined,
): JsonChange[];
export function diffJson(
  before: unknown,
  after: unknown,
  redactKeys: ReadonlySet<string>,
): Promise<JsonChange[]>;
export function diffJson(
  before: unknown,
  after: unknown,
  redactKeys?: ReadonlySet<string>,
): JsonChange[] | Promise<JsonChange[]>;
export function diffJson(
  before: unknown,
  after: unknown,
  redactKeys?: ReadonlySet<string>,
): JsonChange[] | Promise<JsonChange[]> {
  if (redactKeys) return diffMaskedJson(before, after, redactKeys);
  const changes: JsonChange[] = [];
  walk(before, after, "$", changes);
  return changes;
}
