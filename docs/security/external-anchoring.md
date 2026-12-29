# External anchoring

What `@caisson-sh/audit-worm` proves when the last hash of an audit chain is stored outside your own
systems, and what it does not.

## Why

The chain and its anchor in write-once storage show a change to anyone who trusts your storage. An
insider with full rights over both could still rewrite them together. External anchoring sends the
chain's length and last hash to an outside service from time to time, so a later check has something to
compare with. Only hashes leave your systems, never log entries.

## Two grades

| Grade                    | Service                                     | What it proves                                                               | What it leaves open                                                     |
| ------------------------ | ------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `trusted-timestamped`    | A timestamp authority (RFC 3161) you choose | The anchor existed at that time, says a clock that is not yours              | Someone who can destroy the chain, the storage and the receipt together |
| `externally-transparent` | A public log (Rekor v2 or OpenTimestamps)   | The same, to people who hold nothing of yours: the log itself is the witness | The log has to stay reachable for someone who has no receipt            |

Do not describe the first grade as "externally verifiable". The receipt sits in your own storage; under
the default GOVERNANCE mode a person with the right permission can delete it. The two grades are
separate values in the code, and a timestamp target cannot be built with the second one.

## What leaves your systems

- **Timestamp authority:** one SHA-256 hash per checkpoint, sent to the address you configure. There is
  no default address. Plain `http` and internal addresses are allowed on purpose, because the answer is
  signed and only a hash is sent.
- **Rekor v2:** a signed entry with the anchor's hash. The address comes from a signing configuration you
  supply. You can run your own Rekor and point the configuration at it.
- **OpenTimestamps:** the bare hash, sent to the calendar servers you configure.

A public log entry can never be deleted: that it exists, and when, stays visible for good. So a public
target can only be built with a value that is created from an exact acknowledgement sentence.

Without a configured target nothing is sent. The package has no scheduler: your application decides when
a checkpoint is made (`anchor-checkpoint.ts`).

## Checking

`verifyExternal(accountId)` in
[`verify-external.ts`](../../packages/audit-worm/src/verify-external.ts) refuses to pass on any doubt:

- **Timestamp:** a receipt exists for the current chain length, its hash equals the live anchor, and the
  token's signature and its certificate chain are valid. You name the authorities you trust in
  `trustAnchors`; without them the check answers `verified: false`.
- **Rekor:** the same, then a check without network access: the log's signature over its checkpoint, the
  proof that the entry is part of it (RFC 6962), and the entry's hash. You supply the
  keys of the logs you trust in `trustedRoot`. Keep old ones, so receipts can be checked after a log is
  replaced.
- **OpenTimestamps:** submitting works, checking does not. A full check needs Bitcoin block headers, which
  this package does not read, so it reports `verified: false`.

The tests use recorded data under `packages/audit-worm/src/__fixtures__/rekor-v2/` and call no service.
