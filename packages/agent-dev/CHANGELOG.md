# Changelog of @caisson-sh/agent-dev

## 0.7.0 (not released yet)

- Fix the secret check of `writeBundle` letting credentials through that `@caisson-sh/kernel` knows: GitLab
  tokens, Stripe webhook secrets, newer Slack tokens, PGP private keys, passphrases, a password in a URL
  without a user name, `password:value` without a space, and a YAML value on the next line. The check now
  asks the kernel and has no list of its own.

  What to do: if a file is refused now, look at it first. For harmless text, rename the field or leave the
  file out of the bundle.

- Tenant memory files now have case-safe names. An old file answers with a migration-required 404 until it is moved. Stop every old process and back up each database with its `-wal`, `-shm` and `-journal` files. Then install this version and, before you start the app, call `migrateTenantDb(root, tenantId)`, exported by this package, once for each tenant. `Acme.db` belongs to tenant `Acme`. If two tenants may have shared one file on a disk that ignores case, separate their records first. The local-store 2.0.0 notes cover links, WAL mode and expiry dates.
- Breaking: Guarded writes refuse linked bundle destinations and recognizable credentials. Common token counters, JSON schemas in JSON files and empty values remain usable. Claude tool aliases now use the expected names, skill metadata stays text, and the bundled review gate fails when git status fails. If your target folder itself is a link, pass the real folder. Run the emitter again so existing files pick up the new tool names and metadata quotes. The check goes by field names and shapes, so it can refuse harmless text. A JSON file that has the same key twice in one object is refused too. There is no switch: rename the field, or leave the file out of the bundle.

Earlier versions: see the changelog inside the package on npm.
