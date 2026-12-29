# Decisions

The choices that shaped these packages: the problem, what was chosen, why, and what it costs. Each
entry names the file that shows it.

## 1. Postgres separates tenants, not the application

**Problem.** In a shared database, one forgotten `WHERE account_id = …` shows a customer the rows of
another customer.

**Choice.** Every tenant table has forced row-level security. `withTenant(db, accountId, fn)` opens a
transaction, switches to an unprivileged role and binds the account. Without it, a query returns
nothing. An empty account id is refused, and so is a role that could bypass the policies.

**Cost.** Every read needs a transaction and a role switch, and a query outside `withTenant` looks
like an empty table until you know the rule. The function trusts the account id it is given, so it has
to come from a verified session, never from a request parameter.

[`packages/tenancy-rls/src/rls.ts`](../packages/tenancy-rls/src/rls.ts)

## 2. "Not yours" reads as "not found"

**Problem.** A 403 answer for another tenant's record confirms that the record exists.

**Choice.** `TenancyError` has the HTTP status 404 and the code `not_found`, the same as a missing
record. An error the packages do not know becomes a plain 500; its original text never reaches the
client.

**Cost.** Support staff cannot tell the two cases apart from the response. The server log has to say it.

[`packages/kernel/src/errors.ts`](../packages/kernel/src/errors.ts)

## 3. The audit chain lives in two stores

**Problem.** A hash chain in one database proves little: whoever can rewrite the rows can also
recompute the hashes, or cut off the end.

**Choice.** Entries are rows in Postgres, where the application role may insert and read but not update
or delete. After each append, the chain length and last hash are written once to an object store with
retention, under a key that contains the length. `verify` compares both stores.

**Why not only one.** The object store alone would lose SQL queries over the log. Postgres alone would
vouch for itself.

**Cost.** One object write per append, and that write cannot be part of the database transaction. If it
succeeds and the commit then fails, appends for that tenant stop until someone reconciles them. The
code prefers a stopped log to a log with an entry nobody anchored.

[`packages/audit-worm/src/chain-store.ts`](../packages/audit-worm/src/chain-store.ts)

## 4. The irreversible storage mode needs a typed sentence

**Problem.** S3 Object Lock has two modes. COMPLIANCE cannot be undone by anyone, not even the account
owner, so one wrong date locks data for years. GOVERNANCE can be lifted with a special permission.

**Choice.** GOVERNANCE is the default. COMPLIANCE needs an object that is only created from an exact
acknowledgement sentence and names the bucket it is for. The store also refuses it outside production
and under a test runner.

**Cost.** The default is weaker than "nobody can delete this", and the documentation has to say so.

[`packages/audit-worm/src/store.s3.ts`](../packages/audit-worm/src/store.s3.ts)

## 5. One encryption key per tenant, derived instead of stored

**Problem.** With one key for all, a single leak opens every tenant. With one stored key per tenant,
someone has to store, back up and rotate them.

**Choice.** The default derives each tenant's key with HKDF-SHA256 from one master key, the tenant id
and a key version. The encrypted value carries its format, algorithm and key version, so old values
stay readable after a rotation. An unknown version is an error, never a guess. AWS, GCP and Azure key
services fit behind the same interface.

**Cost.** Whoever has the master key has every tenant key. A derived key also cannot be destroyed, which
matters for the next decision.

[`packages/field-crypto/src/derive.ts`](../packages/field-crypto/src/derive.ts) ·
[`envelope.ts`](../packages/field-crypto/src/envelope.ts)

## 6. An encrypted cell belongs to its row, and erasing means destroying the key

**Problem.** Valid ciphertext can be copied from one row into another and still decrypt. And personal
data in backups and append-only logs cannot simply be deleted.

**Choice.** `encryptField` authenticates the tenant, key version, column and row id together with the
value, so a moved cell fails to decrypt. For erasure, a key service holds one key per tenant or person,
and deleting that key makes the ciphertext unreadable everywhere. Personal data inside an audited
payload is therefore stored encrypted, so the chain still verifies afterwards.

**Cost.** The row id must exist before the insert, so ids are created in the application. The
convenient column type cannot know the row, so it only binds the column; it is for less sensitive
fields. Erasure works only with the key service, not with derived keys.

[`packages/field-crypto/src/encrypt-field.ts`](../packages/field-crypto/src/encrypt-field.ts) ·
[`crypto-shred.ts`](../packages/field-crypto/src/crypto-shred.ts)

## 7. Credits are whole numbers, charged before the work

**Problem.** Charging after the work gives work away when the process crashes. Fractions drift. A
repeated webhook or a double click charges twice.

**Choice.** Balances are integers, and every change is a row that is never edited. The debit happens
first; a short wallet answers 402 with the required and available amounts. Two unique indexes, one for
provider events and one for request keys, let the database absorb repeats.

**Cost.** Work that fails after the debit needs an explicit refund.

[`packages/credits/src/credits.ts`](../packages/credits/src/credits.ts)

## 8. An AI call is reserved, then settled

**Problem.** The price of a model call is known only afterwards, but decision 7 charges first.

**Choice.** `reserve` estimates the cost and debits it. `reconcile` corrects it to the real usage, once,
even when it is retried. Reaching a hard limit opens a circuit breaker, and the next call is refused
before it reaches the provider.

**Cost.** The call that crosses the limit still runs; the limit stops the one after it. A bad estimate
blocks credits until the call is settled.

[`packages/ai-meter/src/meter.ts`](../packages/ai-meter/src/meter.ts)

## 9. When the content filter is down, nothing passes

**Problem.** A moderation service that times out leaves two options: let the text through or stop.

**Choice.** Stop, with status 422. A policy can opt out with `failOpen`, but only for outages, not for a
real hit. Text that looks like a credential is blocked before any filter runs, and that check has no
switch.

**Cost.** An outage at the filter becomes an outage of the feature.

[`packages/guardrails/src/guard.ts`](../packages/guardrails/src/guard.ts)

## 10. An evidence pack never fills a gap

**Problem.** A generated report that hides a missing proof is worse than no report.

**Choice.** If one control has no usable evidence, the pack is refused as a whole and the error lists the
gaps. A flagged item needs a written reason. The body contains no hidden clock and sorts its keys, so
the same input gives the same bytes, and a test can compare them.

**Cost.** One missing item blocks everything, even when the other controls are complete.

[`packages/compliance-core/src/evidence/assemble.ts`](../packages/compliance-core/src/evidence/assemble.ts)

## 11. The pack does not bring its own verifier

**Problem.** An early version put a small verifier program into the pack. Whoever could change the pack
could also replace that program with one that prints "PASS". The signature did not cover it.

**Choice.** The pack contains no program. The signature covers a list of every file and its hash, and the
verifier is a separate package. It asks for the fingerprint of the signer's key from another channel,
because a key inside the pack cannot vouch for itself.

**Cost.** The reader has to install something and obtain a fingerprint before the first check.

[`packages/verify-pack`](../packages/verify-pack) ·
[`packages/kernel/src/evidence/pack.ts`](../packages/kernel/src/evidence/pack.ts)

## 12. "Maps to" is not "implements"

**Problem.** Tables that map a library to SOC 2 or ISO 27001 easily promise too much.

**Choice.** A row says `maps-to` unless a test or CI job in this repository proves the control. An
`implements` row without a pointer to that proof does not compile. Every row also states what stays the
adopter's job, and the export carries a disclaimer inside the file.

**Cost.** The tables look modest next to marketing pages. A deleted test lowers the claim.

[`packages/oscal-spine/src/crosswalks/regime-crosswalk.ts`](../packages/oscal-spine/src/crosswalks/regime-crosswalk.ts)

## 13. Released migrations are frozen, comments included

**Problem.** Many packages bring their own tables, but an application has one database and one history.

**Choice.** Each package has its own numbered SQL files. The generator merges them in dependency order
into one sequence with one checksum. If a migration that already ran has different bytes, the run stops.

**Cost.** Even a comment in a released file cannot be improved any more. That is why some SQL files here
still mention internal record numbers (`ADR-…`) that lead nowhere.

[`packages/kernel/src/migration-assembly.ts`](../packages/kernel/src/migration-assembly.ts) ·
[`packages/migrate/src/runner.ts`](../packages/migrate/src/runner.ts)

## 14. An agent can only run commands from a list

**Problem.** An AI agent with a shell can run anything, and text from outside can end up in the command.

**Choice.** A call names a registered command. Its arguments are checked against a schema and passed as a
list, never as a shell string. Proposing and running are separate steps, so a person can approve in
between. An empty list allows nothing.

**Cost.** Each command has to be described first. The list limits which program starts, not what that
program does: this is not an operating-system sandbox.

[`packages/tool-exec/src/propose.ts`](../packages/tool-exec/src/propose.ts) ·
[`tool-exec.ts`](../packages/tool-exec/src/tool-exec.ts)
