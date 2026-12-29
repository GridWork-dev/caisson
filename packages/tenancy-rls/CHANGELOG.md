# Changelog of @caisson-sh/tenancy-rls

## 0.7.1 (not released yet)

- `createPgPool` could not connect through PgBouncer or the pooled address of Neon, which Neon shows by default. For such an address the time limits are now set in each transaction. What to do: nothing for Neon. For another PgBouncer pass `{ pooled: true }`.
- `withTenant` checked the rights of the role `app` once per process. If someone gave it `SUPERUSER` or `BYPASSRLS` later, every tenant saw all rows until the next restart. It is now checked in every transaction. What to do: update.
- A `withTenant` for another tenant inside an open one on the same connection now throws `TenancyError`. With a transactor of your own that nests transactions, the outer call went on with the rows of the inner tenant. The transactors of this package never did.

## 0.7.0

Security release with breaking changes. Most apps only need to update.

### BREAKING

- **A query you did not wait for throws.** Before, a query that you started inside `withTenant` and did not `await` could run later, inside the next customer's transaction. What to do: `await` every query inside the callback. With `createPgTransactor` the error is an `InternalError`, not a `TenancyError`.
- **`withTenant` throws when nothing was saved.** Before, it returned your result although Postgres had undone everything, because a query had failed and your code caught the error. This is an `InternalError` too. What to do: let the error leave the callback, or use a savepoint.
- **`buildTenantPolicySql` accepts only names.** Before, it put table, column and role into the SQL without a check, so a name from outside could add SQL of its own. Now it takes a plain name, a quoted column or role, and a column with one cast, such as `account_id::text`. Everything else throws `ValidationError`, also expressions that worked: `meta->>'account_id'`, `lower(account_id)`, `account_id::uuid::text`, `account_id::varchar(64)` and `docs.account_id`. A table with its schema, such as `billing.docs`, throws as well: run `SET search_path TO billing` first and pass `docs`. What to do about the others: rules that are in your database stay as they are. For a new one, add a generated column and pass its name:

  ```sql
  ALTER TABLE docs ADD COLUMN account_id text
    GENERATED ALWAYS AS (lower(meta->>'account_id')) STORED;
  ```

### Fixed

- When the rollback after an error failed, the connection went back to the pool with the work still open, and the next caller could save it. Such a connection is now closed.
- A user id left on a connection could show rows of another account, if your own rule accepts either a customer or a user. Each function now clears the other id.
- If you wrote your own `Transactor` that uses one connection for several calls, two `withTenant` for different customers could mix: one inside the other, or both started at the same moment. Now both throw `TenancyError`. What to do: give each call a connection of its own.
- A database connection that dropped inside a transaction ended the whole process.
- If your tests use a stand-in for a `pg` client, it needs `on`, `off`, and `command: "COMMIT"` in the answer to `COMMIT`.

Earlier versions: see the changelog inside the package on npm.
