# Security model

What the packages defend against, how, and where the defence ends. These are building blocks: nobody
outside the project has audited them, and using them certifies nothing.

| Threat                                                | Defence                                                                       | Where                              |
| ----------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------- |
| A query forgets its tenant filter                     | Forced row-level security; without `withTenant` a query returns nothing       | `tenancy-rls`                      |
| A role that ignores the policies                      | `withTenant` refuses a role with SUPERUSER or BYPASSRLS                       | `tenancy-rls`                      |
| An answer reveals that another tenant's record exists | The denial is a 404                                                           | `kernel` (`errors.ts`)             |
| An error message leaks SQL or a stack trace           | An error that is not one of the typed errors becomes a plain 500              | `kernel` (`errors.ts`)             |
| Someone edits or cuts the audit log                   | Hash chain in Postgres, last hash in write-once storage, compared by `verify` | `kernel`, `audit-worm`             |
| Storage is locked by accident                         | GOVERNANCE mode by default; COMPLIANCE needs an exact acknowledgement         | `audit-worm`                       |
| One leaked key opens every tenant                     | One key per tenant                                                            | `field-crypto`                     |
| Ciphertext is moved to another row, column or tenant  | The position is authenticated together with the value (`encryptField`)        | `field-crypto`                     |
| Personal data has to be erased from logs and backups  | Destroy the person's key in the key service                                   | `field-crypto`, `retention-runner` |
| A forged payment webhook                              | Signature check over the raw body, in constant time                           | `billing`                          |
| The same webhook arrives twice                        | A unique index in the database                                                | `credits`, `billing-orchestration` |
| An AI loop spends without limit                       | Credits reserved before the call, hard limits, circuit breaker                | `ai-meter`                         |
| A credential or personal data goes to a model         | Input check before the call; credentials are always blocked                   | `guardrails`                       |
| The content filter is down                            | The call is blocked unless the policy opts out                                | `guardrails`                       |
| An agent runs an arbitrary command                    | A list of allowed commands, checked arguments, no shell                       | `tool-exec`                        |
| A server is tricked into calling an internal address  | Address check before outgoing requests                                        | `kernel` (`ssrf.ts`)               |
| Someone swaps files inside an evidence pack           | A signature over the list of all files, checked by a separate package         | `kernel`, `verify-pack`            |

[Decisions](decisions.md) explains the less obvious choices and what they cost.

## Where the defence ends

- **What you put in an error.** A typed error goes to the client as it is, message and details.
  Put only things in that the client may read, never SQL, a stack trace or a secret.
- **The account id.** `withTenant` trusts the id it receives. Take it from a verified session.
- **The master key.** With derived keys, whoever holds it can decrypt every tenant. A key service moves
  that risk to the cloud account.
- **The database owner.** Row-level security limits the application role. An administrator can read and
  change everything; the audit chain makes changes visible, it does not prevent them.
- **The audit chain in your own storage.** It convinces people who trust that storage. For everyone else
  the last hash has to be published outside, see [external anchoring](security/external-anchoring.md).
- **`tool-exec`.** It limits which programs start. What they do afterwards is not contained.
- **Pattern matching.** The local content filter and the search for personal data use patterns, so they miss
  some cases.
