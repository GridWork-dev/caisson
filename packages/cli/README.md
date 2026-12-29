# @caisson-sh/cli

Starts a new TypeScript project with the `@caisson-sh` packages you pick, for example database access rules, audit logs or field encryption.

## Install

```sh
npm install @caisson-sh/cli
```

Runs on a server or your own machine (Node or Bun), not in a browser. The package has two commands, and neither has the name of the package:

- `create-caisson` makes a new project.
- `caisson` helps in an existing one: it looks up UI components, checks your code and handles agent runs.

`npx --package`, as below, also works without installing first.

## Example

```sh
npx --package @caisson-sh/cli create-caisson my-app \
  --module @caisson-sh/kernel@0.11.0 \
  --module @caisson-sh/tenancy-rls@0.7.1
```

This writes a new folder `my-app` and runs `git init` in it. The files:

```text
.github/workflows/ci.yml
.gitignore
.oxlintrc.json
AGENTS.md
README.md
package.json
src/__golden__/smoke.json
src/golden.test.ts
tsconfig.json
```

`package.json` lists the packages you picked, at exactly those versions:

```json
"dependencies": {
  "@caisson-sh/kernel": "0.11.0",
  "@caisson-sh/tenancy-rls": "0.7.1"
}
```

This is the output of version 0.10.0. The one on npm, 0.9.0, writes no `.gitignore`: add one for `.env` and other secret files before your first commit. It knows only the package versions of September 2026, which have known defects. For these two they are `kernel@0.10.1` and `tenancy-rls@0.6.2`.

Then run `bun install` and `bun run build` in the folder.

## What it gives you

- `create-caisson` with no flags: asks for the name and the packages. Outside a terminal, a missing one is an error.
- `--module <id@version>`: one package, repeatable. An unknown name or version stops the command before anything is written.
- `--framework next`: adds a Next.js starter with sample code for checking a signed-in user, database, billing, jobs and email.
- `--deploy railway`, `--deploy fly` or `--deploy vercel`: adds a Dockerfile, and a config file for Railway and Fly.
- `--dry-run` prints the file list and writes nothing. `--out <dir>` picks another folder.
- `caisson describe button --json`: prints the props and variants of a component of [ui](../ui/README.md).
- `caisson doctor [dir]`: checks how your code uses those components. It exits with 1 if it finds an error.
- `caisson run start`, `approve`, `deny`, `status`: start an agent run, or decide on one that waits for a person.
- `generate`, `createFileSetWriter`: the same steps as functions. `main` from `@caisson-sh/cli/create` runs the whole command, and ends your process on an error.

## What it does not do

- It accepts one version of each package: the one in the list that comes with this CLI. For a newer one, update the CLI.
- It installs nothing, and writes no code that uses the packages you pick.
- It writes a `.gitignore`, and the files from `--deploy` keep secret files and packages out of the image. Add your own secret files if they have other names.
- It writes no lockfile. Commit the one from your first `bun install`: the generated CI and Dockerfiles need it, and Bun.
- Without `--framework next` there is no app, so add a `start` script before you use a Dockerfile from `--deploy`.
- The Next.js starter has no sign-in page: the token must come from another service. Its billing webhook fails until you add a provider, jobs run in memory, and no email is sent until you set `RESEND_API_KEY` and `RESEND_FROM`.
- It refuses a folder that is not empty. `createFileSetWriter({ overwrite: true })` replaces files of the same name and keeps the others.
- `caisson doctor` and `caisson run start` need an MCP server (a program that gives tools to coding agents) that you write with [mcp-server](../mcp-server/README.md). Put the program in `CAISSON_MCP_COMMAND` (such as `node`) and its arguments in `CAISSON_MCP_ARGS` (such as `server.js`). Arguments are split at spaces, so a path with a space does not work.
- `caisson doctor` takes at most 500 files of up to 200,000 characters each. With more it ends with an error: check smaller folders.
- `caisson run start` waits 60 seconds. Then it ends with a timeout error and stops your server, which cuts off a longer agent run.
- `caisson run approve`, `deny` and `status` need `DATABASE_URL`, `CAISSON_ACCOUNT_ID` and the tables of [agent-trajectory](../agent-trajectory/README.md). `approve` only queues a job: your own worker continues the run. Nothing checks the name in `--actor`.
- `create-caisson` without arguments asks questions in a terminal. Elsewhere it prints its usage and ends with exit code 1.

## Where it runs

- `create-caisson` and `@caisson-sh/cli/create`: Node 20.12 or newer, and Bun.
- `caisson` and `@caisson-sh/cli`: Node 22.12 or newer, and Bun. They load the job queue [pg-boss](https://www.npmjs.com/package/pg-boss), which asks for that version.
- Neither entry works in a browser bundle.

## Status

Version 0.10.0, not released yet. npm has 0.9.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
