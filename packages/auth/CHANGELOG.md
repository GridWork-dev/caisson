# Changelog of @caisson-sh/auth

## 0.4.7

Security release. Please update, **and run the SQL below once. Until then your database stays open.** Your calls stay as they are.

### Fixed

- Code running for a signed-in user (`withUser`) could delete that user's memberships in every account. Affected: every database with the table from `ACCOUNT_MEMBER_SCHEMA_SQL` of version 0.4.6 or older. What to do: run this once, as the owner of the table. It replaces the rules of the table and changes no rows. A new database does not need it.

  ```ts
  import { ACCOUNT_MEMBER_POLICY_MIGRATION_SQL } from "@caisson-sh/auth";
  await db.transaction((tx) => tx.exec(ACCOUNT_MEMBER_POLICY_MIGRATION_SQL));
  ```

  To go back, drop the rules `account_member_isolation` and `account_member_own_rows` and run the `CREATE POLICY` statement of `ACCOUNT_MEMBER_SCHEMA_SQL` from 0.4.6. That opens the hole again.

- `verifyAccountJwt` accepted a signed token with an empty user or account id, and one in the second in which it expires. It also accepted several spellings of one token, which could get around a list of refused tokens. All of these now throw `Invalid token`. What to do: if you read a token from a file, remove the line break at its end first.
- `deriveTokenLookupKey` accepted an empty key, and then anyone could compute the stored values. It now throws `ConfigError`. What to do: set a key. If yours was empty, stored values no longer match, so users must sign in again.

Earlier versions: see the changelog inside the package on npm.
