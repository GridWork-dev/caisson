# @caisson-sh/migrate

Runs plain SQL migration files from several folders as one ordered history in one Postgres database, for TypeScript projects split into packages or modules. It also stops when a migration that already ran has been edited.

## Install

```sh
npm install @caisson-sh/migrate pg
```

Runs on a server (Node or Bun), not in a browser. `pg` is needed only for the ready-made Postgres connection. The second example uses [PGlite](https://www.npmjs.com/package/@electric-sql/pglite) instead, a Postgres that runs inside your process:

```sh
npm install @electric-sql/pglite
```

## Example

This applies the files in `./migrations`. It needs a running Postgres and its address in `DATABASE_URL`:

```ts
import { Pool } from "pg";
import { assembleSelected, runMigrations } from "@caisson-sh/migrate";
import { pgMigrationApplier } from "@caisson-sh/migrate/pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const plan = assembleSelected([{ slug: "app", dir: ".", dependsOn: [] }]);
await runMigrations(plan, pgMigrationApplier(pool));
await pool.end();
```

The same with two modules, where one depends on the other. PGlite is not a `pg` pool, so the example writes the database part itself:

```ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { assembleSelected, runMigrations } from "@caisson-sh/migrate";
import type { AppliedMigration, MigrationApplier } from "@caisson-sh/migrate";

// Two modules, each with its own migrations folder.
const root = mkdtempSync(join(tmpdir(), "migrate-demo-"));
for (const [slug, sql] of [
  ["users", "CREATE TABLE users (id int PRIMARY KEY);"],
  ["billing", "CREATE TABLE invoices (user_id int REFERENCES users);"],
] as const) {
  mkdirSync(join(root, slug, "migrations"), { recursive: true });
  writeFileSync(join(root, slug, "migrations", `0001_${slug}.sql`), sql);
}

const plan = assembleSelected([
  { slug: "billing", dir: join(root, "billing"), dependsOn: ["users"] },
  { slug: "users", dir: join(root, "users"), dependsOn: [] },
]);
rmSync(root, { recursive: true });
console.log("order:", plan.sequence.map((m) => m.filename).join(", "));

const db = new PGlite();
await db.exec(
  "CREATE TABLE schema_version (version int PRIMARY KEY, checksum text)",
);
const applier: MigrationApplier = {
  applied: async () =>
    (
      await db.query<AppliedMigration>(
        "SELECT version, checksum FROM schema_version",
      )
    ).rows,
  apply: (m) =>
    db.transaction(async (tx) => {
      await tx.exec(m.sql);
      await tx.query("INSERT INTO schema_version VALUES ($1, $2)", [
        m.seq,
        m.checksum,
      ]);
    }),
};
console.log(
  "first run applied:",
  (await runMigrations(plan, applier)).applied.join(", "),
);
console.log(
  "second run skipped:",
  (await runMigrations(plan, applier)).skipped.join(", "),
);
await db.close();
```

Prints:

```text
order: 0001_users.sql, 0002_billing.sql
first run applied: 1, 2
second run skipped: 1, 2
```

## What it gives you

- `assembleSelected`: reads `<dir>/migrations/NNNN_name.sql` from each folder, or `<dir>/src/migrations/` if there is no `migrations`, puts dependencies first and renumbers everything into one sequence. It throws on a circular dependency or a repeated `slug`.
- `runMigrations`: applies what is new, in order, and returns what it applied and skipped. It throws if the text of a migration that already ran has changed.
- `pgMigrationApplier`: the Postgres side for a `pg` pool. It creates a `schema_version` table and runs each migration in its own transaction.
- `emitMigrationFileSet`: returns the merged files and a JSON list of checksums as text, for you to write to disk and commit.
- `readPackageMigrations`: reads one folder without merging.

## What it does not do

- It does not go backwards. There are no down migrations. If one fails, that one is rolled back and the earlier ones stay.
- It does not keep numbers stable by itself. A new file in an early folder moves all later ones, and the next run on an existing database throws `checksum drift`. For a database that already has data, pass the released order as the second argument of `assembleSelected`: the `ledger` from your saved `schema_version.json`.
- It does not lock. If two processes migrate at once, one of them can fail. Run it from one place, before your app starts.
- It does not warn about a wrong path. A folder that does not exist throws. One without `migrations` or `src/migrations` counts as empty. Files with other names are ignored, and so is a `dependsOn` name it does not know.
- It does not notice a database that is ahead of your files.
- It sorts file names as text. Pad the numbers: `0002`, not `2`.
- Each migration runs in a transaction, so `CREATE INDEX CONCURRENTLY` fails.
- It does not look for the tables of other Caisson packages. Some ship SQL files: list the package folder as `dir`, for example `node_modules/@caisson-sh/audit-worm`. Others export the SQL as text, like `ACCOUNT_MEMBER_SCHEMA_SQL` in [auth](../auth/README.md). Copy that into a file of your own.
- It does not back up your database.

## Where it runs

- `@caisson-sh/migrate`: Node and Bun. It reads files, so it does not work in a browser bundle.
- `@caisson-sh/migrate/pg`: Node and Bun, with `pg` 8 and a Postgres server. TypeScript projects also need `@types/pg`.
- For another database, write the two functions of `MigrationApplier` as in the second example.

## Status

Version 0.3.0, not released yet. npm has 0.2.15, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
