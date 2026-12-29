// src/store.ts — local hybrid retrieval. Raw `bun:sqlite` over sqlite-vec `vec0` (FLOAT[N],
// dimension fixed at table creation) + FTS5, fused by Reciprocal Rank Fusion (RRF_K=60). The
// `sqlite-vec` extension must load or `LocalStore.open` throws. Once open, retrieval works on
// FTS5 alone when no query vector is supplied or the vector query fails. The embedding that
// produces a vector is an INJECTED SEAM — this module never calls a model, opens no socket, and
// is deterministic for a fixed input (golden-pinned at `src/__golden__/rrf-ranking.json`).
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as sqliteVec from "sqlite-vec";
import { ValidationError } from "@caisson-sh/kernel";
import { fuseByRrf } from "./rrf.ts";

let sqliteSelected = false;

/** Select Homebrew SQLite before the package's first database is opened on macOS. */
export function selectSqlite(): void {
  if (sqliteSelected || process.platform !== "darwin") return;
  sqliteSelected = true;
  const candidates = [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      Database.setCustomSQLite(path);
    } catch {
      // Other code may already have loaded SQLite. A plain tenant connection can still
      // use it, and LocalStore's extension load reports whether vectors are supported.
    }
    return;
  }
}

/** A document to index: a stable string id, its FTS text, and an OPTIONAL embedding (the seam). */
export interface StoreDoc {
  id: string;
  text: string;
  embedding?: number[];
}

/** A hybrid-search request. `queryVector` omitted (or a failed vec leg) ⇒ FTS5-only retrieval. */
export interface HybridSearchOptions {
  queryText: string;
  queryVector?: number[];
  limit?: number;
  /**
   * Multiplier on the FTS (bm25) leg's RRF contribution; the vec leg stays 1.0. Default 1.0 —
   * symmetric fusion, byte-identical to the pre-option behavior (the committed RRF golden). Raise
   * above 1 when exact-term evidence should outrank semantic-neighborhood evidence
   * (a corpus dense with near-duplicate sections buries the canonical exact-match page on the vec
   * leg). Must be a positive finite number; anything else THROWS (flag-never-guess).
   */
  ftsWeight?: number;
}

/** A fused result: the document id and its RRF score (higher = better). */
export interface SearchHit {
  id: string;
  score: number;
}

/** A page request for {@link LocalStore.list} — a plain enumeration, not a ranked query. */
export interface ListOptions {
  limit?: number;
  offset?: number;
}

/** One listed document: id + text only (no score — `list` is not a ranked retrieval). */
export interface ListedDoc {
  id: string;
  text: string;
}

const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 500;
const MAX_VECTOR_CANDIDATES = 4096;

/** Clamp a caller-supplied limit into `[1, LIST_MAX_LIMIT]`; a bad/absent value falls back to the default. */
function clampListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LIST_DEFAULT_LIMIT;
  return Math.min(LIST_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

/** Clamp a caller-supplied offset to a non-negative integer; a bad/absent value is `0`. */
function clampListOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

interface RowId {
  rowid: number;
}

export class LocalStore {
  private constructor(
    private readonly db: Database,
    private readonly dim: number,
  ) {}

  /**
   * Open a store. `dim` fixes the `vec0` vector width at table creation — every indexed embedding
   * must match it. `path` defaults to an in-memory DB (tests); a per-tenant file path is resolved
   * by `tenant-db.ts`, where the path itself IS the isolation boundary.
   */
  static open(opts: { dim: number; path?: string }): LocalStore {
    if (!Number.isInteger(opts.dim) || opts.dim <= 0) {
      throw new ValidationError("local-store dim must be a positive integer", {
        received: opts.dim,
      });
    }
    selectSqlite();
    const db = new Database(opts.path ?? ":memory:");
    try {
      db.loadExtension(sqliteVec.getLoadablePath());
      const existing = db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'docs_vec'",
        )
        .get();
      if (existing !== null) {
        const width = /\bembedding\s+float\s*\[\s*(\d+)\s*\]/i.exec(
          existing.sql,
        )?.[1];
        if (width === undefined || Number(width) !== opts.dim) {
          throw new ValidationError(
            "local-store vector dimension does not match the existing database",
          );
        }
      }
      db.exec(
        "CREATE TABLE IF NOT EXISTS docs (rowid INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT UNIQUE NOT NULL, text TEXT NOT NULL)",
      );
      db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(text)");
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS docs_vec USING vec0(rowid INTEGER PRIMARY KEY, embedding FLOAT[${opts.dim}])`,
      );
      return new LocalStore(db, opts.dim);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Insert or replace a document. The FTS row is ALWAYS written; the vec row is written only when an
   * embedding is supplied. A mismatched embedding dimension THROWS (flag-never-guess) — never padded
   * or truncated.
   */
  upsert(doc: StoreDoc): void {
    this.upsertMany([doc]);
  }

  /** Insert a corpus atomically with one transaction. */
  upsertMany(docs: readonly StoreDoc[]): void {
    this.db
      .transaction((batch: readonly StoreDoc[]) => {
        for (const doc of batch) this.writeDocument(doc);
      })
      .immediate(docs);
  }

  private writeDocument(doc: StoreDoc): void {
    if (doc.embedding !== undefined && doc.embedding.length !== this.dim) {
      throw new ValidationError("embedding dimension mismatch", {
        expected: this.dim,
        received: doc.embedding.length,
      });
    }
    const existing = this.db
      .prepare("SELECT rowid FROM docs WHERE doc_id = ?")
      .get(doc.id) as RowId | null;
    if (existing) this.deleteRow(existing.rowid);

    const info = this.db
      .prepare("INSERT INTO docs(doc_id, text) VALUES (?, ?)")
      .run(doc.id, doc.text);
    const rowid = Number(info.lastInsertRowid);
    this.db
      .prepare("INSERT INTO docs_fts(rowid, text) VALUES (?, ?)")
      .run(rowid, doc.text);
    if (doc.embedding !== undefined) {
      this.db
        .prepare("INSERT INTO docs_vec(rowid, embedding) VALUES (?, ?)")
        .run(rowid, new Float32Array(doc.embedding));
    }
  }

  /**
   * Hybrid retrieval: rank by vector KNN and by FTS5 independently, then fuse by RRF. The vec leg is
   * skipped when no `queryVector` is given and is caught-and-skipped on a backend failure (degrade to
   * FTS5-only, the always-available floor); the FTS leg runs whenever `queryText` is non-empty. A
   * query vector of the wrong dimension is an explicit caller error and THROWS.
   */
  hybridSearch(opts: HybridSearchOptions): SearchHit[] {
    const limit = opts.limit ?? 10;
    const legLimit = Math.max(limit * 8, 50);
    const ftsWeight = opts.ftsWeight ?? 1;
    // The option's own boundary guard, kept HERE (not delegated to `fuseByRrf`'s leg-weight floor)
    // so a bad caller value still throws under its own name BEFORE either leg queries the database.
    if (!Number.isFinite(ftsWeight) || ftsWeight <= 0) {
      throw new ValidationError("ftsWeight must be a positive finite number", {
        received: ftsWeight,
      });
    }

    const vecRanks = this.vecLeg(opts.queryVector, legLimit);
    const ftsRanks = this.ftsLeg(opts.queryText, legLimit);

    // RRF fusion (rrf.ts — the ONE implementation): every leg a doc appears in contributes
    // weight/(RRF_K + rank); sum across legs, score descending, rowid-ascending tie-break. The FTS
    // contribution is scaled by `ftsWeight` (default 1 — the symmetric classic form).
    const ranked = fuseByRrf(
      [
        { ranks: vecRanks, weight: 1 },
        { ranks: ftsRanks, weight: ftsWeight },
      ],
      { limit },
    );
    if (ranked.length === 0) return [];

    return ranked.map(({ key, score }) => ({ id: this.docId(key), score }));
  }

  /**
   * Page recent documents newest-first (by insertion `rowid`) — a plain enumeration companion to
   * {@link hybridSearch}, for a read-only consumer that wants "what's in here" rather than a ranked
   * query (e.g. an agent-memory inspector's `/memory` view). `limit`/`offset` are clamped, never
   * thrown on — a bad page request degrades to the default page rather than erroring a dev tool.
   */
  list(opts: ListOptions = {}): ListedDoc[] {
    const limit = clampListLimit(opts.limit);
    const offset = clampListOffset(opts.offset);
    const rows = this.db
      .prepare(
        "SELECT doc_id, text FROM docs ORDER BY rowid DESC LIMIT ? OFFSET ?",
      )
      .all(limit, offset) as { doc_id: string; text: string }[];
    return rows.map((r) => ({ id: r.doc_id, text: r.text }));
  }

  close(): void {
    this.db.close();
  }

  // --- internal ---

  private deleteRow(rowid: number): void {
    this.db.prepare("DELETE FROM docs_fts WHERE rowid = ?").run(rowid);
    this.db.prepare("DELETE FROM docs_vec WHERE rowid = ?").run(rowid);
    this.db.prepare("DELETE FROM docs WHERE rowid = ?").run(rowid);
  }

  /** Vector KNN leg → rowid→rank (1-based). Empty when no vector, no stored vectors, or a leg fault. */
  private vecLeg(
    queryVector: number[] | undefined,
    legLimit: number,
  ): Map<number, number> {
    const ranks = new Map<number, number>();
    if (queryVector === undefined) return ranks;
    if (queryVector.length !== this.dim) {
      throw new ValidationError("query embedding dimension mismatch", {
        expected: this.dim,
        received: queryVector.length,
      });
    }
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM docs_vec").get() as {
        n: number;
      }
    ).n;
    const k = Math.min(legLimit, count, MAX_VECTOR_CANDIDATES);
    if (k <= 0) return ranks;
    try {
      const rows = this.db
        .prepare(
          "SELECT rowid FROM docs_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance ASC",
        )
        .all(new Float32Array(queryVector), k) as RowId[];
      rows.forEach((r, i) => ranks.set(r.rowid, i + 1));
    } catch {
      // Vec backend hiccup (e.g. extension fault) → degrade to FTS5-only (the available floor).
    }
    return ranks;
  }

  /** FTS5 leg → rowid→rank (1-based). Empty when the query is blank or fails to parse. */
  private ftsLeg(queryText: string, legLimit: number): Map<number, number> {
    const ranks = new Map<number, number>();
    if (!queryText.trim()) return ranks;
    try {
      const rows = this.db
        .prepare(
          "SELECT rowid FROM docs_fts WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts) ASC LIMIT ?",
        )
        .all(sanitizeFts(queryText), legLimit) as RowId[];
      rows.forEach((r, i) => ranks.set(r.rowid, i + 1));
    } catch (error) {
      // A missing or damaged index and a locked database need to surface to the caller.
      if (
        !(error instanceof Error) ||
        !/^(?:fts5: syntax error|unterminated string)/i.test(error.message)
      ) {
        throw error;
      }
    }
    return ranks;
  }

  private docId(rowid: number): string {
    const row = this.db
      .prepare("SELECT doc_id FROM docs WHERE rowid = ?")
      .get(rowid) as { doc_id: string } | null;
    if (!row) throw new ValidationError("missing doc row for fused id");
    return row.doc_id;
  }
}

/**
 * Sanitize caller text into an FTS5 query that cannot inject operators: each whitespace-split
 * token becomes its own quoted phrase, OR-joined. Quoting the WHOLE query as one phrase (the
 * previous behavior) demanded the tokens appear adjacent in order — every natural-language
 * multi-word query ("refund policy", "how do I install") matched zero rows, silently killing
 * the FTS leg of hybrid retrieval. OR keeps recall high; bm25 still ranks multi-term matches
 * first.
 */
function sanitizeFts(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((t) => `"${t.replace(/"/g, '""')}"`)
    .join(" OR ");
}
