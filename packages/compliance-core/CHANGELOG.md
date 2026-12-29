# Changelog of @caisson-sh/compliance-core

## 0.8.0 (not released yet)

- Evidence-pack format `"3"` and drift-alert reliability fixes.
- **Update `@caisson-sh/compliance-core` and `@caisson-sh/oscal-spine` together** (and `@caisson-sh/compliance@3.0.0`, which re-exports both). New evidence packs use format `"3"`, where unfilled `required: true` manual attachments count as gaps and duplicate `controlId` entries are rejected. Legacy format `"2"` packs remain readable under their original rule.
- **Drift alerts:** On the first run after upgrading, each control whose required manual attachment was already missing fires one drift alert; subsequent unchanged runs stay quiet. Multiple results from one collector under one control combine with worst-status-wins; `flagged -> flagged` reason changes emit `"still failing, reason changed"` alerts with a per-reason `dedupeKey`; long reasons embed a full-reason digest before the 2000-character cutoff; failed alert deliveries preserve already-delivered alerts in the saved snapshot and throw `InternalError` naming undelivered controls (or an empty `alertChannels` list).

Earlier versions: see the changelog inside the package on npm.
