# Changelog of @caisson-sh/access-review

## 0.4.0 (not released yet)

- Access-review audit-integrity and validation fixes.
- **Migration required:** Apply `0002_access_review_campaign_immutable_close.sql`. Without applying this migration, there is no database trigger preventing closed access reviews from being reopened. Its `.down.sql` script drops the trigger/function and removes the migration's `schema_version` row by checksum.
- **Reviewer and close checks:** `recordDecision` requires `actorId` (the signed-in user id) and refuses non-reviewers and self-review; `openCampaign` refuses reviewee lists containing the reviewer (already-open reviews that include the reviewer close at their deadline). `closeCampaign` stamps Postgres `closed_at` first so concurrent servers write at most one closing entry; use `finishCampaignClose` from a single caller to append a missing closing entry if a prior close failed after Postgres updated. CSV rows containing commas or quotes throw `ValidationError`.

Earlier versions: see the changelog inside the package on npm.
