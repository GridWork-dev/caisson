# Changelog of @caisson-sh/org-controls

## 0.5.0 (not released yet)

- Security fixes for admin-write RLS policies, WorkOS SSO, Clerk session verification, the role check of `withAdminWrite`, and member removal.
- **Admin-write RLS SQL:** Re-run `buildAdminWritePolicySql` / `buildAdminSelectPolicySql` on existing databases. Existing databases remain open to login roles that inherit `admin_write` until the updated `current_user = '<role>'` policies are applied. Both builders accept plain and quoted role identifiers (such as `"admin-write"`) while rejecting malformed names, the name `public` (Postgres reads it as every role) and SQL injection characters. `buildAdminWritePolicySql` now also drops an older read policy of `buildAdminSelectPolicySql` on the same table. A table holds one of the two staff policies. Applying one removes the other, also when it was made for a different role.
- **Clerk session verification:** Accepts only Clerk session tokens carrying `typ: "JWT"` and `cat: "cl_B7d4PD111AAA"`. Refuses pending sessions, JWT templates (`cl_B7d4PD222AAA`), tokens without a `cat` header (including OIDC ID tokens), machine tokens, OAuth tokens, opaque API keys, unknown token kinds, and empty `authorizedParties: []`. Test suites that sign their own Clerk session JWTs must add `cat: "cl_B7d4PD111AAA"` to the JWT header. Local `jwtKey` verifiers are isolated per instance with no shared key cache.
- **WorkOS SSO:** `createWorkosSsoProvider` requires `connectionId`, requires an `https:` `redirectUri` (or loopback `http:` on `localhost`, `127.0.0.1`, or `[::1]`), verifies `profile.connection_id`, accepts documented extra WorkOS fields and `organization_id: null`, and returns `connectionId` (update test doubles expecting `{ userId, email }` only) plus optional `organizationId`.
- **Member removal:** `removeAccountMember` guards `DELETE` against concurrent owner promotion while keeping concurrent removal by another server an idempotent no-op.
- **Role check in every call:** `withAdminWrite` reads the rights of `admin_write` in every transaction, before it assumes the role. It checked once per database object before, so a role that was given `BYPASSRLS` or `SUPERUSER` while the process ran was still used.

Earlier versions: see the changelog inside the package on npm.
