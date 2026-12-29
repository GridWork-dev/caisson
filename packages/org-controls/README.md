# @caisson-sh/org-controls

For TypeScript apps where each customer has an account in Postgres: manages who belongs to an account, connects WorkOS or Clerk sign-in, and gives your own staff a separate database role. It builds on [auth](../auth/README.md) and [tenancy-rls](../tenancy-rls/README.md), which are installed with it.

## Install

```sh
npm install @caisson-sh/org-controls @caisson-sh/auth
npm install @electric-sql/pglite   # only for the example
```

Runs on a server (Node or Bun), not in a browser. `@caisson-sh/org-controls/browser` has only the owner check. PGlite is a Postgres that runs inside your process.

## Example

```ts
import { PGlite } from "@electric-sql/pglite";
import {
  ACCOUNT_MEMBER_SCHEMA_SQL,
  ensurePersonalAccount,
} from "@caisson-sh/auth";
import {
  addAccountMember,
  listAccountMembers,
  removeAccountMember,
} from "@caisson-sh/org-controls";

const db = new PGlite();
await db.exec("CREATE ROLE app NOLOGIN");
await db.exec(ACCOUNT_MEMBER_SCHEMA_SQL);

// The first user owns the account. A "seat" is a normal member.
await ensurePersonalAccount(db, "user-1");
await addAccountMember(db, "owner", "user-1", "user-2");

const show = async () =>
  (await listAccountMembers(db, "user-1"))
    .map((m) => `${m.userId}=${m.role}`)
    .join(" ");
console.log("members:", await show());

await addAccountMember(db, "seat", "user-1", "user-3").catch((e) =>
  console.log("a seat cannot add people:", e.name),
);

await removeAccountMember(db, "owner", "user-1", "user-1", "user-2");
console.log("members:", await show());
await db.close();
```

Prints:

```text
members: user-1=owner user-2=seat
a seat cannot add people: AuthzError
members: user-1=owner
```

## What it gives you

- `listAccountMembers`, `addAccountMember`, `removeAccountMember`: the members of one account. Adding and removing throw unless the role you pass in is `owner`.
- `assertCanManageMembers`: the same owner check alone. It also works in a browser, to hide a button.
- `createClerkSessionVerifier`: checks a Clerk session token and returns user, account and role. A bad or expired token throws `AuthnError`.
- `createWorkosSsoProvider`: builds the WorkOS sign-in link for one connection and turns the returned code into a user id, an email, the connection and the organization, if there is one.
- `withAdminWrite`: runs your database code as the `admin_write` role, which can change rows of every customer.
- `ADMIN_WRITE_ROLE_BOOTSTRAP_SQL`, `buildAdminWritePolicySql`, `buildAdminSelectPolicySql`: the SQL that creates this role and opens a table to it, for reading and writing or for reading only.

## What it does not do

- It does not find out who is calling. `addAccountMember` and `removeAccountMember` believe the role and the account id you pass. Take both from the same checked session, not from the request. Every user owns their own account, so an owner role with another account's id opens that account.
- `listAccountMembers` has no owner check. Any code with the account id gets the list.
- It sends no invitations and does not check that a user id exists. Adding an existing member again changes nothing, not even the role.
- It cannot remove an owner or change a role. Removing a member does not end their open sessions.
- Clerk: a user without an active organization becomes `owner` of an account with their own user id. In an organization, only the Clerk role `admin` becomes `owner`. It does not read your member table. The role comes from the token: after you take a role away in Clerk, an issued token keeps it until it expires, by default 60 seconds plus 5 seconds of tolerance. Set `authorizedParties`, or a token made for any other site on the same Clerk instance is accepted. An empty list throws, and so does a session that still has steps open.
- WorkOS: `connectionId` is required and checked. You get the connection and, if there is one, the organization, so compare them. Do not find or link users by email alone: a company's own sign-in system decides which email it sends. None of this was tried against the live service: the tests use made-up answers. You create and check `state` and start the session. The redirect address must use https, except on your own machine.
- `withAdminWrite` does not limit you to one customer, check the caller or write a log. Filter on the account id in every query.
- The SQL is yours to apply: a role `app`, the member table, and the `admin_write` role. Your database login must be allowed to switch to both roles (`GRANT app, admin_write TO your_login`). Both must be ordinary roles: with a superuser role it throws.
- `buildAdminWritePolicySql` does not turn on row-level security (Postgres rules that hide other customers' rows). Use `buildTenantPolicySql` from tenancy-rls first. It gives no right to delete. A table holds one of the two staff policies. Applying one removes the other, also when it was made for a different role. Run the new SQL on databases that already have these policies. Anything but a name throws.

## Where it runs

- `@caisson-sh/org-controls`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/org-controls/browser`: Node, Bun and browsers. It has `assertCanManageMembers` only.
- Members and staff changes need Postgres. Clerk and WorkOS need an account there. You pass the keys in: it reads no environment variables.

## Status

Version 0.5.0, not released yet. npm has 0.4.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
