# Contributing

Bug reports and small, focused pull requests with a test are welcome. The project is looked after in
spare time, so an answer can take a while. For a larger change, open an issue first.

Security problems: never in a public issue, see [SECURITY.md](SECURITY.md).

## Setup

You need [Bun](https://bun.sh) in the version that `package.json` names, and Node 22 or newer. The
tests need neither Docker nor a database: Postgres runs inside the test process (PGlite).

```sh
bun install
bun run check                                 # build, lint, types, tests, package checks
bun run --filter @caisson-sh/<package> test   # one package
```

| Command                                   | What it does                                                          |
| ----------------------------------------- | --------------------------------------------------------------------- |
| `bun run format`                          | formats the code (oxfmt)                                              |
| `bun run lint:repo`                       | lints everything, including the import boundaries                     |
| `bun run standards`                       | licences, dependency direction, manifests, tenant policies            |
| `BLESS=1 bun run --filter <package> test` | rewrites the expected files under `__golden__/`; read the diff        |
| `bun run test:live`                       | tests against real services; needs your own accounts, never run in CI |

Six tests for the OSCAL export are skipped unless `oscal-cli` is installed. CI installs it.

## Rules

- TypeScript strict. No `any` and no `console.log` in package code.
- Check every outside input with a strict Zod schema.
- Outgoing requests go through `fetchWithTimeout`. Secrets are compared with `timingSafeEqual`.
- Money and credits are whole numbers.
- When in doubt, refuse: a missing tenant, key or answer is an error, not a default.
- Packages depend downwards only, see [architecture](docs/architecture.md).
- Never change a released SQL migration, not even a comment. Add a new one.
- Only `ai-config` and `ai-kit` import an AI provider SDK.

## Pull requests

One change per pull request, with a test that fails without it. A change under `packages/` needs a
changeset (`bunx changeset`) that tells users what changed. Commit subjects follow
[Conventional Commits](https://www.conventionalcommits.org/), for example
`fix(auth): reject expired sessions`.

Releases to npm: see [releasing](docs/releasing.md).

Contributions are licensed under [Apache-2.0](LICENSE), section 5. There is no contributor agreement.
