# Changelog of @caisson-sh/local-sync

## 0.3.0 (not released yet)

- Persist a monotonic replica clock, reject out-of-range future changes, and support incremental merges that remember the winning live changes and tombstones.

  Replace `parseChangeset(input)` followed by `log.assertApplicable(batch)` with `log.integrate(input)`. Pass retained peer batches through it once on upgrade and integrate new batches in the same transaction as row application and watermark advancement. Round-by-round callers must switch from `reconcileWithTombstones` to `reconcileIncremental` and persist its complete state. Start by replaying the retained histories of every replica.

  If an incoming saved batch is refused as too far ahead, set it aside, have its sender correct the clock and recover, then pull the replacement history. Use `needsClockRecovery()` after correcting a clock. Note `log.replicaId` first: that is the old identity your peers must retire. Call `recoverReplica(local => { ... })` after correcting an outlier or restoring or cloning a replica. The synchronous callback must replace saved state and materialized rows on the same connection. Start with the supplied state from `capture(0)`, reset peer watermarks to zero, and rebuild from every peer history. Peers must retire the old identity, discard its stored batches, reset watermarks, and rebuild from all histories, even when both peers previously accepted the future timestamps. If a complete history is unavailable, restore a verified common snapshot before resuming. Review repaired edits before replay. Recovery re-keys exact-time ties, so simultaneous conflicting edits can resolve differently on replay.

Earlier versions: see the changelog inside the package on npm.
