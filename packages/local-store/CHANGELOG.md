# Changelog of @caisson-sh/local-store

## 2.0.0 (not released yet)

- Tenant files now have case-safe names. Legacy files produce a migration-required 404 until moved. Identify each tenant from the exact legacy filename, so `Acme.db` belongs to the verified tenant `Acme`. On a case-insensitive disk, verify the file was never shared and separate mixed records using trusted ownership evidence before migrating. Stop every old process and back up the database and its SQLite sidecars. Then install this version and, before the app starts, call `migrateTenantDb(root, tenantId)` for each verified tenant. If it reports `destination-exists`, an old process has created the old file again after the move: stop it, and merge the rows of the two files yourself. Resume a stopped migration by rerunning the same call. It keeps the file in DELETE journal mode. Enable WAL on the new path only after migration completes. Symbolic or additional hard links are refused. Bring externally linked files into the root using a verified SQLite backup and retire the old links before migrating. Upgrade `agent-dev` to 0.7.0 if it opens these files.

  Store `expirySource` when persisting memory items. For old facts whose deadline is known to come from `defaultTtlMs`, set `expirySource: "default"` once to retain sliding expiry. Unknown and explicit deadlines stay fixed. The previous strict memory schema rejects the added field. An expired duplicate is a fresh write.

  Failed upserts preserve the existing document and both indexes. Reopen stores using their original vector width. The vector leg ranks up to 4,096 candidates. On macOS, select SQLite by opening a local-store connection before unrelated Bun SQLite connections. Keyword searches surface database errors, and the embed guard redacts recognized credential forms.

Earlier versions: see the changelog inside the package on npm.
