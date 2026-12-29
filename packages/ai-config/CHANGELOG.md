# Changelog of @caisson-sh/ai-config

## 0.4.0 (not released yet)

- Check lane names on parse and lookup, and add opt-in private-address support for self-hosted lanes.
- `parseAiSettings` now refuses settings whose `defaultLane` is not one of the configured `lanes` (and does not repeat the rejected value in the error message).
- `resolveProvider` checks only configured lane names so JavaScript object properties such as `constructor` or `toString` throw `NotFoundError`.
- Added optional `allowPrivateBaseUrl` on `local` and `ollama` lanes only (refused on hosted providers).

What to do:

- Set `defaultLane` to the name of one of your lanes.
- Set `allowPrivateBaseUrl: true` only on `local` or `ollama` lanes that need a private or HTTP host.

## 0.3.12

No change in the code. This version uses the fixed `@caisson-sh/kernel`.

### What to do

- Update together with the other `@caisson-sh` packages, so that only one version of the kernel is installed.

Earlier versions: see the changelog inside the package on npm.
