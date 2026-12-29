# @caisson-sh/tenancy-rls

Keeps each customer's rows apart in one shared Postgres database, for TypeScript apps that serve many customers. It uses row-level security (Postgres rules that hide other customers' rows), so a query without a `WHERE` still returns one customer's data.

## Install

```sh
npm install @caisson-sh/tenancy-rls
```

Runs on a server (Node or Bun), not in a browser. TypeScript projects also need `@types/pg`. The first example uses [PGlite](https://www.npmjs.com/package/@electric-sql/pglite), a Postgres that runs inside your process:

```sh
npm install @electric-sql/pglite
```

## Example

```ts
import { PGlite } from "@electric-sql/pglite";
import { buildTenantPolicySql, withTenant } from "@caisson-sh/tenancy-rls";

const db = new PGlite();
await db.exec(`
  CREATE ROLE app NOLOGIN;
  CREATE TABLE invoice (id int PRIMARY KEY, account_id text NOT NULL, total int NOT NULL);
  ${buildTenantPolicySql("invoice")}
  INSERT INTO invoice VALUES (1, 'acct_a', 100), (2, 'acct_a', 250), (3, 'acct_b', 900);
`);

// No WHERE here. Postgres adds the filter.
const rows = await withTenant(db, "acct_a", async (tx) => {
  const result = await tx.query("SELECT id, total FROM invoice ORDER BY id");
  return result.rows;
});
console.log("acct_a reads:", JSON.stringify(rows));

try {
  await withTenant(db, "acct_a", (tx) =>
    tx.query("INSERT INTO invoice VALUES (4, 'acct_b', 1)"),
  );
} catch (error) {
  console.log("acct_a writes for acct_b:", (error as Error).message);
}
await db.close();
```

Prints:

```text
acct_a reads: [{"id":1,"total":100},{"id":2,"total":250}]
acct_a writes for acct_b: new row violates row-level security policy for table "invoice"
```

In an app, use a connection pool. This needs a running Postgres with the role, table and policy from above:

```ts
import {
  createPgPool,
  createPgTransactor,
  withTenant,
} from "@caisson-sh/tenancy-rls";

const db = createPgTransactor(createPgPool(process.env.DATABASE_URL ?? ""));

export function largeInvoices(accountId: string) {
  return withTenant(db, accountId, async (tx) => {
    const { rows } = await tx.query(
      "SELECT id, total FROM invoice WHERE total > $1",
      [200],
    );
    return rows;
  });
}
```

## What it gives you

- `withTenant`: runs your callback in one transaction, as the role `app`, for one customer id. It throws on an empty id.
- `buildTenantPolicySql`: returns the SQL that turns on the rules for a table and lets `app` read and write it. The rules bind the table's owner too.
- `withUser`: the same for a user id, for tables with your own rule on `app.current_user`.
- `createPgTransactor`: runs transactions on a [pg](https://www.npmjs.com/package/pg) pool you own. It rolls back when your callback throws.
- `createPgPool`: a pg pool with timeouts set. It throws on an empty connection string.
- `createSupabaseTransactor`: the same for a Supabase connection string. It throws if the port is 6543, the transaction pooler.
- `queryDrizzle`, `execDrizzle`: run a [Drizzle](https://www.npmjs.com/package/drizzle-orm) query inside `withTenant`.
- `createPrismaBridge`: `$queryRawUnsafe` and `$executeRawUnsafe`, with Prisma's signatures, inside `withTenant`.

## What it does not do

- It does not protect queries outside `withTenant` if your app logs in as a superuser or a `BYPASSRLS` role, such as the default roles of Supabase and Neon. Those see every row. Log in as an ordinary role.
- It does not create the role `app`. Run `CREATE ROLE app NOLOGIN` once, then `GRANT app TO` your login role. `withTenant` throws if `app` is missing, a superuser or `BYPASSRLS`.
- It does not apply the policy SQL. Put it in a migration for every table with customer data. A table without it is not protected.
- `buildTenantPolicySql` needs a text column, `account_id` by default. For a `uuid` column pass `column: "account_id::text"`. Anything but a plain name throws, also a table with a schema in front (`public.invoice`). Postgres refuses the SQL on a second run.
- `withTenant` always uses the role `app`, also if you built the policy for another one. Inside an open `withTenant`, a second one for another tenant throws.
- For an address that goes through PgBouncer, pass `{ pooled: true }` to `createPgPool`. It recognises the pooled address of Neon by itself.
- It does not stop your own SQL. Code in the callback can run `RESET ROLE` or change `app.current_account`, so keep user input in query parameters.
- It does not make one connection safe for two transactions at the same time. If you write your own `Transactor`, give each call a connection of its own.
- It does not check who is asking. Take the customer id from a verified session, for example with [auth](../auth/README.md), never from the request.
- It gives no rights on sequences. A `serial` column needs `GRANT USAGE` on its sequence for `app`.
- `createPgPool` opens at most 2 connections and stops a statement after 25 seconds. For other values, pass your own pool to `createPgTransactor`.
- `queryDrizzle` returns database column names, not the names in your Drizzle table. In a join, two columns called `id` become one, so give each its own name with `.as(...)`. `$executeRawUnsafe` returns 0 unless the statement has `RETURNING`. Prisma calls such as `findMany` are not covered.
- Await everything inside `withTenant`: a query sent after the callback has ended throws. If you catch a failed query in the callback, `withTenant` still throws, because Postgres rolled back.

## Where it runs

- `@caisson-sh/tenancy-rls`: Node and Bun. It does not work in a browser bundle. It installs `pg`. If a browser project needs the policy SQL, call `buildTenantPolicySql` in your build and ship the text.
- Your data lives in your Postgres. Drizzle and Prisma are optional and not installed.

## Status

Version 0.7.1, not released yet. npm has 0.7.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
