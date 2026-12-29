/**
 * Pure table transforms behind DataTablePro — filtering, sorting, grouping/aggregation, and CSV
 * serialization. Kept free of React and the DOM so they are unit-tested directly and reused
 * server-side. A component builds a `columnKey → value accessor` map from its columns and drives
 * these over it.
 */

export type Cell = string | number | boolean | null | undefined;
export type Accessor<T> = (row: T) => Cell;
export type AccessorMap<T> = Record<string, Accessor<T>>;

export type FilterOp =
  | "contains"
  | "equals"
  | "notEquals"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export interface ColumnFilter {
  columnKey: string;
  op: FilterOp;
  /** The comparand as typed by the user; numeric ops parse it. */
  value: string;
}

export type SortDir = "asc" | "desc";
export interface SortState {
  columnKey: string;
  dir: SortDir;
}

export type Aggregator = "count" | "sum" | "avg" | "min" | "max";

export interface RowGroup<T> {
  /** The stringified group value (stable map/React key). */
  key: string;
  /** The raw group value. */
  value: Cell;
  rows: T[];
}

/** Ordering used by sort — numbers numerically, everything else by locale string; nullish last. */
export function compareCells(a: Cell, b: Cell, dir: SortDir = "asc"): number {
  const aMissing = a == null || Number.isNaN(a);
  const bMissing = b == null || Number.isNaN(b);
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  const sign = dir === "asc" ? 1 : -1;
  if (typeof a === "number" && typeof b === "number") return sign * (a - b);
  return sign * String(a).localeCompare(String(b));
}

/** True if `cell` satisfies `op value`. Numeric ops require both sides to be finite numbers;
 *  a non-numeric side fails the predicate (the row simply does not match — never a throw). */
export function matchesFilter(
  cell: Cell,
  op: FilterOp,
  value: string,
): boolean {
  const text = cell == null ? "" : String(cell);
  const q = value.trim();
  switch (op) {
    case "contains":
      return text.toLowerCase().includes(q.toLowerCase());
    case "equals":
      return text.toLowerCase() === q.toLowerCase();
    case "notEquals":
      return text.toLowerCase() !== q.toLowerCase();
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (text.trim() === "" || q === "") return false;
      const c = typeof cell === "number" ? cell : Number(text);
      const v = Number(q);
      if (!Number.isFinite(c) || !Number.isFinite(v)) return false;
      if (op === "gt") return c > v;
      if (op === "gte") return c >= v;
      if (op === "lt") return c < v;
      return c <= v;
    }
  }
}

/** Rows satisfying EVERY filter (AND). A filter naming an unknown column is ignored (no accessor). */
export function applyFilters<T>(
  rows: readonly T[],
  filters: readonly ColumnFilter[],
  accessors: AccessorMap<T>,
): T[] {
  if (filters.length === 0) return [...rows];
  return rows.filter((row) =>
    filters.every((f) => {
      const acc = accessors[f.columnKey];
      if (!acc) return true;
      return matchesFilter(acc(row), f.op, f.value);
    }),
  );
}

/** Rows sorted by one column (stable via index tiebreak). No-op if the column has no accessor. */
export function sortRows<T>(
  rows: readonly T[],
  sort: SortState | null,
  accessors: AccessorMap<T>,
): T[] {
  if (!sort) return [...rows];
  const acc = accessors[sort.columnKey];
  if (!acc) return [...rows];
  return rows
    .map((row, i) => [row, i] as const)
    .sort((a, b) => {
      const c = compareCells(acc(a[0]), acc(b[0]), sort.dir);
      return c !== 0 ? c : a[1] - b[1];
    })
    .map(([row]) => row);
}

/** Group rows by a column's value, preserving first-seen order. */
export function groupRows<T>(
  rows: readonly T[],
  accessor: Accessor<T>,
): RowGroup<T>[] {
  const groups = new Map<string, RowGroup<T>>();
  for (const row of rows) {
    const value = accessor(row);
    const key = value == null ? "\u0000null" : String(value);
    const existing = groups.get(key);
    if (existing) existing.rows.push(row);
    else groups.set(key, { key, value, rows: [row] });
  }
  return [...groups.values()];
}

/** Aggregate a column over a row set. `count` counts rows; the numeric aggregators ignore
 *  non-numeric cells and return null when no numeric value is present. */
export function aggregate<T>(
  rows: readonly T[],
  accessor: Accessor<T>,
  agg: Aggregator,
): number | null {
  if (agg === "count") return rows.length;
  const nums: number[] = [];
  for (const row of rows) {
    const v = accessor(row);
    const n = typeof v === "number" ? v : Number(v);
    if (typeof v !== "boolean" && v != null && v !== "" && Number.isFinite(n)) {
      nums.push(n);
    }
  }
  if (nums.length === 0) return null;
  switch (agg) {
    case "sum":
      return nums.reduce((a, b) => a + b, 0);
    case "avg":
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    // min/max via a loop, not `Math.min(...nums)` — the spread pushes every element as a call
    // argument and blows the engine's arg limit (RangeError) past ~125k rows. nums.length > 0 here.
    case "min": {
      let m = nums[0]!;
      for (let i = 1; i < nums.length; i++) if (nums[i]! < m) m = nums[i]!;
      return m;
    }
    case "max": {
      let m = nums[0]!;
      for (let i = 1; i < nums.length; i++) if (nums[i]! > m) m = nums[i]!;
      return m;
    }
  }
}

/** Quote RFC 4180 text and neutralize spreadsheet formula prefixes in text cells. */
function csvField(cell: Cell): string {
  if (typeof cell === "number" && Number.isFinite(cell)) return String(cell);
  const value = cell == null ? "" : String(cell);
  const escaped = value.replace(/"/g, '""');
  if (/^[=+\-@\t\r\n]/.test(value)) return `"'${escaped}"`;
  return /[",\r\n]/.test(value) ? `"${escaped}"` : value;
}

/** Serialize typed cells to RFC 4180 CSV with CRLF line endings. */
export function toCsv(rows: readonly (readonly Cell[])[]): string {
  return rows.map((r) => r.map(csvField).join(",")).join("\r\n");
}
