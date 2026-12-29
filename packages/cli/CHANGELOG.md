# Changelog of @caisson-sh/cli

## 0.10.0 (not released yet)

- Fix the `create-caisson` and `caisson` commands and the local design-system discovery server doing
  nothing on Node versions without `import.meta.main` (before 22.18, and 24.0 to 24.1): they exited 0
  with no output. `@caisson-sh/kernel/node` now exports `isMainModule`, which these entries use to
  tell that they were started directly.
- Export the generator's `main(argv)` from `@caisson-sh/cli/create`, so another package can start
  `create-caisson` programmatically under Node or Bun. Running the `create-caisson` bin is unchanged.
- New projects ship Git and container exclusions for common secrets. Existing projects generated with 0.9.0 or earlier should add a `.gitignore` with `node_modules/`, `dist/`, `.next/`, `.env*`, `!.env.example`, `*.pem`, `*.key`, `.npmrc` and `.dev.vars`, and copy the `.dockerignore` of a newly generated project. Rotate any live credentials committed in the past. For an existing Fly project, add `ENV PORT=8080` in the Dockerfile. The Vercel template defaults to port 80, which requires a container runtime that permits its unprivileged user to bind that port.

  Overwrite now replaces only generated paths and preserves unrelated files. It refuses a symlink target, and a partial failure can leave earlier replacements applied. Back up or explicitly remove stale paths if a previous caller relied on whole-folder replacement.

  `caisson doctor` reports skipped package-manager lockfiles to stderr and still checks eligible files. A lockfile skip alone does not change the exit status. Other files above the size limit or a project above the file count limit produce an error. Use smaller directories to check large projects. Incomplete non-interactive scaffolds and `caisson run start --help` print help.

- Generated projects tell you to run `bun run test`. A bare `bun test` also picks up built output.
- New Next.js starters queue a verification email with the HTTPS link supplied by trusted signup code. Upgrade this starter alongside email 2.0.0. The starter does not issue verification links itself.
- Require `@modelcontextprotocol/sdk` 1.32 or newer, which fixes published security advisories. The generated Next.js starter now requires Next.js 16.4.1.

Earlier versions: see the changelog inside the package on npm.
