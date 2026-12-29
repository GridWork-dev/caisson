# Changelog of @caisson-sh/oscal-spine

## 0.3.0 (not released yet)

- OSCAL export accuracy and pack format `"3"` compatibility.
- **Update `@caisson-sh/oscal-spine` and `@caisson-sh/compliance-core` together.** OSCAL export marks unfilled `required: true` manual attachments as `not-satisfied` with a POA&M item and accurate posture on both format `"3"` and legacy format `"2"` packs.
- OSCAL SAR lists only the pack's controls via `include-controls`, clean POA&M items omit empty `related-observations`, and `defineRegimeCrosswalk` rejects malformed seed URLs with `ValidationError`.

Earlier versions: see the changelog inside the package on npm.
