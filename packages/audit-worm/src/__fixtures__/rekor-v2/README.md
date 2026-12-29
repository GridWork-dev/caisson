# Rekor v2 test data

Recorded files that let the Rekor check run without network access.

| File                  | What it is                                                          | Source                                                                                   |
| --------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `golden-entry.json`   | A real log entry, written for this test, one field split into lines | `log2025-1.rekor.sigstore.dev`, 2026-07-17 (public)                                      |
| `trusted_root.json`   | The public keys of the Sigstore logs, including retired ones        | [sigstore/root-signing](https://github.com/sigstore/root-signing), Apache-2.0, unchanged |
| `signing_config.json` | A signing configuration that names the log to write to              | Written for this test                                                                    |

The entry was signed with a throwaway key whose seed is `sha512("caisson-r1-derisk-throwaway-ed25519-seed")[:32]`.
It covers the sample anchor `{"length":42,"tipHash":"aaa…","genesisHash":"bbb…"}` and no personal data.

An old `trusted_root.json` does not break the check of a stored receipt, because the receipt contains the
log's key. A newer one is only needed to record a new entry from a newer log.
