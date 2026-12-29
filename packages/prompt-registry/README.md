# @caisson-sh/prompt-registry

Stores numbered versions of your AI prompts in Postgres, so you can switch the live one without a deploy, for TypeScript apps that keep many customers in one database.

## Install

```sh
npm install @caisson-sh/prompt-registry @caisson-sh/tenancy-rls
```

Runs on a server (Node or Bun), not in a browser. `@caisson-sh/prompt-registry/browser` fills in templates without a database. The example also needs `@electric-sql/pglite`.

## Example

```ts
import { PGlite } from "@electric-sql/pglite";
import { withTenant } from "@caisson-sh/tenancy-rls";
import {
  PROMPT_REGISTRY_SCHEMA_SQL,
  registerPrompt,
  renderVersion,
  resolvePrompt,
  setAlias,
} from "@caisson-sh/prompt-registry";

const db = new PGlite(); // Postgres inside this process, in memory
await db.exec("CREATE ROLE app;");
await db.exec(PROMPT_REGISTRY_SCHEMA_SQL);

const prompt = {
  accountId: "tenant-a",
  name: "summary",
  varSpec: { text: "string" as const },
};

await withTenant(db, "tenant-a", async (tx) => {
  await registerPrompt(tx, {
    ...prompt,
    messages: [{ role: "user", content: "Summarize: {{text}}" }],
  });
  await setAlias(tx, {
    accountId: "tenant-a",
    name: "summary",
    alias: "prod",
    version: 1,
  });
  await registerPrompt(tx, {
    ...prompt,
    messages: [{ role: "user", content: "Summarize in one line: {{text}}" }],
  });

  const live = await resolvePrompt(tx, "tenant-a", "summary@prod");
  const newest = await resolvePrompt(tx, "tenant-a", "summary");
  console.log(
    `prod is version ${live.version}, newest is version ${newest.version}`,
  );
  console.log(
    renderVersion(live, { text: "Repeat {{text}} twice" })[0]?.content,
  );
});
await db.close();
```

Prints:

```text
prod is version 1, newest is version 2
Summarize: Repeat \{\{text\}\} twice
```

## What it gives you

- `registerPrompt`: saves a new version. The numbers count up from 1 for each name.
- `resolvePrompt`: finds a prompt by `name` (newest), `name@3` (that version) or `name@prod` (an alias). It throws if there is none.
- `setAlias`: points a name such as `prod` at a version. Going back is the same call with the old number.
- `getVersion`, `getCurrentVersion`, `getAlias`, `listVersions`: read one version or all of them.
- `renderVersion`, `renderPrompt`: fill in `{{name}}` placeholders. A missing, unknown or wrongly typed variable throws. A value cannot add a message or change a role.
- `PROMPT_REGISTRY_SCHEMA_SQL`: the two tables with their access rules.
- `PromptBrowser` from `@caisson-sh/prompt-registry/ui`: a React table of versions you pass in.

## What it does not do

- It has no shared prompts. Each prompt belongs to one account id, no other account can see it, and `setAlias` switches it for that account only. For prompts that all your customers share, use one fixed account id of your own.
- It does not stop prompt injection. A value stays inside its message, but the model still reads it and may follow instructions in it.
- It changes braces. `{` and `}` in a value reach the model as `\{` and `\}`, which also happens to JSON or code you pass in.
- It does not check a template when you save it. A placeholder you did not declare throws when you fill it in. `{{ name }}` with spaces is not a placeholder and stays in the text. A declared variable that no message uses throws already when you save.
- It does not notice that nothing changed. Each `registerPrompt` call makes a version, so do not call it at every start.
- It does not retry. Two saves of one name at the same time can end in a `ConflictError`. Try again in a new transaction.
- An alias made only of digits is refused, because `name@7` means version 7.
- It does not set up the database. Create a role named `app` that is no superuser and has no `BYPASSRLS`, then run the SQL once.
- Row-level security (Postgres rules that hide other customers' rows) works only for that role. Make each call inside `withTenant` from [tenancy-rls](../tenancy-rls/README.md), with an account id from a checked session. The `app` role cannot change or delete versions. A superuser can.
- It does not call a model or count tokens.

## Where it runs

- `@caisson-sh/prompt-registry`: Node and Bun, with Postgres. It does not work in a browser bundle. There is no in-memory store.
- `@caisson-sh/prompt-registry/browser`: also browsers. It has `renderPrompt`, `parsePromptRef` and the input checks, and no database code.
- `@caisson-sh/prompt-registry/ui`: browsers. It needs `react`, `react-dom` and [`@caisson-sh/ui`](../ui/README.md). It ships as TypeScript source, so your build tool must compile it. Plain Node cannot import it.

## Status

Version 2.0.0, not released yet. npm has 1.1.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
