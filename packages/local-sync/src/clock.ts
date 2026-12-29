import type { ChangesetEntry } from "./port.ts";

/**
 * The ordering key for one captured row change. The sender supplies every component.
 * Authenticate peers before accepting their changes.
 */
export interface HlcStamp {
  /** The originating replica's persisted hybrid clock time in milliseconds. */
  readonly physical: number;
  /** The originating `replicaId` (stable per-replica UUID). */
  readonly node: string;
  /** The per-replica monotonic change-log `seq` — disambiguates same-node, same-physical events. */
  readonly counter: number;
}

/**
 * Derive the HLC stamp for one captured change. The entry supplies its clock time (`updatedAt`) and
 * the per-replica counter (`seq`); the changeset's `replicaId` supplies the node. Pure — the stamp is a
 * function of the captured change alone, so the same change always stamps identically on every replica.
 */
export function stampFromEntry(
  entry: ChangesetEntry,
  replicaId: string,
): HlcStamp {
  return { physical: entry.updatedAt, node: replicaId, counter: entry.seq };
}

/**
 * Strict total order over HLC stamps: `< 0` when `a` precedes `b`, `> 0` when `a` follows `b`, `0` only
 * for an identical `(physical, node, counter)`. The greater stamp is the last writer.
 * Compare clock time, then replica id, then log sequence. Replicas merging the same
 * set of changes agree on the winner when each stamp identifies a unique change.
 */
export function compareStamps(a: HlcStamp, b: HlcStamp): number {
  if (a.physical !== b.physical) return a.physical < b.physical ? -1 : 1;
  if (a.node !== b.node) return a.node < b.node ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return 0;
}
