# Changelog of @caisson-sh/compliance

## 3.0.0 (not released yet)

- Security and audit-integrity fixes for support impersonation and evidence-pack re-exports.
- **Migration required:** Apply `0003_impersonation_session_immutable_end.sql`. Without applying this migration, there is no database trigger preventing ended support sessions from being reopened. Its `.down.sql` script drops the trigger/function and removes the migration's `schema_version` row by checksum.
- **Impersonation:** Action and end chain records now read operator, reason, expiry, and end time from Postgres rather than caller-supplied objects, and `recordImpersonatedAction` refuses the reserved labels `"session.begin"` and `"session.end"`.
- **Evidence packs:** Re-exports the updated `@caisson-sh/compliance-core` and `@caisson-sh/oscal-spine` pack format `"3"`, where missing required manual attachments count as gaps and duplicate `controlId` entries are rejected. Update `@caisson-sh/compliance`, `@caisson-sh/compliance-core`, and `@caisson-sh/oscal-spine` together.

Earlier versions: see the changelog inside the package on npm.
