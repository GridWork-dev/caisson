# @caisson-sh/auth

Signed session tokens and account membership for TypeScript apps where one user can belong to several customer accounts. It starts after sign-in: you bring the login system, it works out which account the user acts for and lets your other services check that.

## Install

```sh
npm install @caisson-sh/auth
```

Runs on a server (Node or Bun), not in a browser. The example uses [PGlite](https://www.npmjs.com/package/@electric-sql/pglite), a Postgres that runs inside your process:

```sh
npm install @electric-sql/pglite
```

## Example

```ts
import { PGlite } from "@electric-sql/pglite";
import {
  ACCOUNT_MEMBER_SCHEMA_SQL,
  ensurePersonalAccount,
  generateAccountKeyPair,
  resolveUserAccounts,
  selectActiveAccount,
  signAccountJwt,
  verifyAccountJwt,
} from "@caisson-sh/auth";

const db = new PGlite();
await db.exec(`CREATE ROLE app NOLOGIN; ${ACCOUNT_MEMBER_SCHEMA_SQL}`);

// Your login system has just confirmed that this is user_1.
await ensurePersonalAccount(db, "user_1");
const account = selectActiveAccount(await resolveUserAccounts(db, "user_1"));
if (account === null) throw new Error("user_1 has no account");

// One service signs. Any other service checks with the public key.
const { privateKey, publicKey } = generateAccountKeyPair();
const token = signAccountJwt(account, privateKey);
console.log("session:", JSON.stringify(verifyAccountJwt(token, publicKey)));

try {
  verifyAccountJwt(token, generateAccountKeyPair().publicKey);
} catch (error) {
  console.log("other key:", (error as Error).message);
}
await db.close();
```

Prints:

```text
session: {"userId":"user_1","accountId":"user_1","role":"owner"}
other key: Invalid token
```

## What it gives you

- `signAccountJwt`, `verifyAccountJwt`: short-lived tokens (JWT, signed with Ed25519) that carry a user id, an account id and a role. They last 15 minutes unless you set `ttlSeconds`. Checking throws the same `Invalid token` error for a bad signature, an expired token and wrong contents.
- `generateAccountKeyPair`: the key pair for those tokens, as Node `KeyObject` values.
- `ACCOUNT_MEMBER_SCHEMA_SQL`: the Postgres table of who belongs to which account, with rules that limit each query to one account or one user.
- `ensurePersonalAccount`: gives a new user an account of their own. Calling it again changes nothing.
- `resolveUserAccounts`: lists the accounts a user belongs to, oldest first.
- `selectActiveAccount`: picks the requested account, else the personal one, else the first in the list. It returns `null` for an empty list.
- `requireSession`: returns the session, or throws an error with HTTP status 401 if it is `null`.
- `deriveTokenLookupKey`: turns a session token into a keyed hash, so your database can store the hash instead of the token. An empty key throws.

## What it does not do

- It does not sign anyone in. There are no passwords, social logins, cookies or session storage. `SessionProvider` is only a TypeScript type for connecting your own login system.
- It does not store the signing key. Export the private key, keep it in your secret store and load it at start. A new pair at every start makes all earlier tokens invalid.
- It cannot take a token back. A signed token works until it expires, even if the user was removed from the account.
- It checks the signature, the expiry time and the shape of the contents, but no issuer or audience. Tokens carry no key id. Use one key pair per environment, and try both public keys yourself while you change keys.
- It does not enforce roles. `owner` and `seat` are the only two, and the database lets any code running for an account change its members. Check the role first. [org-controls](../org-controls/README.md) has functions that do.
- `selectActiveAccount` does not report a refused account. If the user is not a member of the requested one, you get another of their accounts.
- The personal account uses the user id as its account id. Make sure no other account can have that id.
- It does not set up the database. Create the role `app`, run the SQL in a migration (once more `ACCOUNT_MEMBER_POLICY_MIGRATION_SQL` if version 0.4.6 or older made your table), and connect as an ordinary role, not a superuser. [tenancy-rls](../tenancy-rls/README.md) explains why and connects to a real Postgres.

## Where it runs

- `@caisson-sh/auth`: Node and Bun. It does not work in a browser bundle.
- The token functions need no database. The account functions need Postgres. It installs `tenancy-rls`, which installs `pg`.

## Status

Version 0.4.7, as on npm. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
