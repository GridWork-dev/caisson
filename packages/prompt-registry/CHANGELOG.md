# Changelog of @caisson-sh/prompt-registry

## 2.0.0 (not released yet)

- Refuse unused variables, spaced placeholders, and digits-only aliases when saving new prompts or aliases, while keeping already-stored prompts and aliases readable.
- `registerPrompt` now throws `ValidationError` if a declared variable in `varSpec` is not used as `{{name}}` in `messages`, or if any message contains a spaced placeholder such as `{{ name }}`. Prompts already stored continue to render with `renderPrompt`.
- `setAlias` now refuses aliases made only of digits (such as `"1"` or `"20261227"`) so they cannot collide with version numbers. Pre-existing digits-only aliases remain readable via `getAlias`.
- JavaScript object property names used as placeholders throw `ValidationError`.
- Comments inside the exported SQL text (`CREDIT_SCHEMA_SQL`, `AI_METER_SCHEMA_SQL`,
  `PROMPT_REGISTRY_SCHEMA_SQL`) no longer name internal documents. The tables are the same.

  What to do: nothing, unless a migration runner of yours checksums this text on every start. Then keep the
  text you have already applied in a file of your own.

What to do:

- Before the next `registerPrompt`, remove unused variables and write `{{name}}` without spaces. A prompt can no longer contain the plain text `{{ word }}`.
- Include at least one letter in every alias passed to `setAlias`; an old digits-only alias cannot be moved, so set a new alias instead.

Earlier versions: see the changelog inside the package on npm.
