// The caller-pool-owned node-postgres Transactor (consolidation C05): one canonical
// BEGIN / COMMIT / best-effort-ROLLBACK / release adapter over the shared TenantExecutor port,
// previously copy-pasted across site, admin, the license deploy entry, the CLI, and the
// generated starter. Pool CONSTRUCTION and lifecycle stay with each caller on purpose — lazy
// init, HMR caching, error listeners, shutdown, and `pool.end()` are caller policy, not
// transaction policy.
import { InternalError } from "@caisson-sh/kernel";
import type { Pool, PoolClient } from "pg";
import type { TenantExecutor, Transactor } from "./rls.ts";

/** What a pool wants set at the start of each transaction, because its server refuses it earlier. */
const transactionLimits = new WeakMap<Pool, string>();

/** For `createPgPool` only: `sql` holds `SET LOCAL` statements. */
export function limitTransactions(pool: Pool, sql: string): void {
  transactionLimits.set(pool, sql);
}

/** One transaction. `ended` is set before COMMIT or ROLLBACK is sent. */
interface PgTransaction {
  readonly client: PoolClient;
  ended: boolean;
}

/**
 * The client of a transaction that is still open. Work that `fn` started and did not wait for can call
 * the executor after the client went back to the pool, where it may already serve another tenant.
 */
function openClient(transaction: PgTransaction): PoolClient {
  if (transaction.ended) {
    throw new InternalError(
      "the transaction has ended; wait for every query inside its callback",
    );
  }
  return transaction.client;
}

function nodePgExecutor(transaction: PgTransaction): TenantExecutor {
  return {
    // `pg`'s `query<T>` constrains `T extends QueryResultRow`; `TenantExecutor.query`'s `T` has
    // no such bound (PGlite, the other driver behind this same port, carries no bound either) —
    // call untyped and cast the rows rather than narrow the shared port to a `pg`-specific
    // generic every other driver would then have to satisfy too.
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]) {
      const res = await openClient(transaction).query(sql, params);
      return { rows: res.rows as T[] };
    },
    async exec(sql: string) {
      // Return the driver result (typed `Promise<unknown>` on the port): five of the seven folded
      // copies did, and PGlite — the test-double driver behind the same port — does too. Resolving
      // `undefined` only in production would be an invisible divergence behind `unknown`.
      return openClient(transaction).query(sql);
    },
  };
}

/**
 * Wrap a caller-owned `pg.Pool` as a `Transactor`: each `transaction(fn)` checks out one client,
 * runs BEGIN → `fn` → COMMIT, rolls back best-effort on any throw (the original error always
 * wins), and discards the client if rollback fails. It also throws when Postgres rolled back instead
 * of committing, because `fn` caught the error of a failed query. The executor passed to `fn` refuses
 * every call once `fn` has settled.
 */
export function createPgTransactor(pool: Pool): Transactor {
  const limits = transactionLimits.get(pool);
  const begin = limits === undefined ? "BEGIN" : `BEGIN; ${limits}`;
  return {
    async transaction<T>(fn: (tx: TenantExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const transaction: PgTransaction = { client, ended: false };
      let discard = false;
      // The pool listens for errors only while a client is idle in it. Without a listener here, a
      // connection that drops between two queries of `fn` would end the whole process.
      const onError = (): void => {
        discard = true;
      };
      client.on("error", onError);
      try {
        await client.query(begin);
        const result = await fn(nodePgExecutor(transaction));
        transaction.ended = true;
        const committed = await client.query("COMMIT");
        // After a failed statement Postgres answers COMMIT with ROLLBACK, and that is not an error.
        if (committed.command !== "COMMIT") {
          throw new InternalError(
            "the transaction was rolled back: a query failed and its error was caught",
          );
        }
        return result;
      } catch (err) {
        transaction.ended = true;
        try {
          await client.query("ROLLBACK");
        } catch {
          // A failed rollback leaves the transaction state unknown.
          discard = true;
        }
        throw err;
      } finally {
        // A discarded client keeps the listener: its socket can still report an error while closing.
        if (!discard) client.off("error", onError);
        client.release(discard);
      }
    },
  };
}
