# @caisson-sh/registry-schema

Checks the list of `@caisson-sh` packages and versions that [cli](../cli/README.md) and [mcp-server](../mcp-server/README.md) work from. You need it directly only if you make or read such a list yourself.

## Install

```sh
npm install @caisson-sh/registry-schema
```

Runs on a server or your own machine (Node or Bun), not in a browser.

## Example

```ts
import {
  assertKnownVersion,
  defineModule,
  loadRegistryIndex,
} from "@caisson-sh/registry-schema";

// Describes one package. It throws if a field is missing, wrong or unknown.
const manifest = defineModule({
  id: "@caisson-sh/kernel",
  version: "0.10.1",
  license: "Apache-2.0",
  description: "Shared helpers.",
});
console.log("stability if you leave it out:", manifest.stability);

// The list: every package with its versions.
const { id, version } = manifest;
const index = loadRegistryIndex({
  schemaVersion: 1,
  modules: [{ id, latest: version, versions: [{ version, manifest }] }],
});

for (const wanted of ["0.10.1", "9.9.9"]) {
  try {
    assertKnownVersion(index, id, wanted);
    console.log(wanted, "is in the list");
  } catch (error) {
    console.log((error as Error).message);
  }
}
```

Prints:

```text
stability if you leave it out: alpha
0.10.1 is in the list
unknown version for @caisson-sh/kernel: "9.9.9"
```

`@caisson-sh/cli` comes with a finished list. Read it with `loadRegistryIndexFromFile("node_modules/@caisson-sh/cli/registry-index.json")`.

## What it gives you

- `defineModule`, `ModuleManifest`: the description of one package: name, version, license, dependencies, a sentence about it, and stability.
- `loadRegistryIndex`, `loadRegistryIndexFromFile`: read a list from a value or a JSON file. They throw if its shape is wrong.
- `assertKnownModule`, `assertKnownVersion`: throw if a name or version is not in the list. Use them before a name from outside goes into a path or a command.
- `moduleAllowlist`: all package names in the list, as a `Set`.
- `assertRegisteredFeatureTag`, `FeatureTagSchema`, `REGISTERED_FEATURE_TAGS`: the fixed names for paid actions that [credits](../credits/README.md) accepts, such as `inference_call`. Any other name throws.

## What it does not do

- It does not work for your own packages. Names must start with `@caisson-sh/`, and the only license it accepts is `Apache-2.0`.
- You cannot add a feature tag from outside. The list is part of the package.
- It checks the shape of a list and that names and versions fit together: a `latest` that is missing, a package or version listed twice, or a description that names another package throws.
- It does not ask npm. A version in the list may not exist there, and a new one on npm is unknown until the list changes.
- It does not check signatures. `gateAttestation` is free text that nothing verifies, so load lists only from a place you trust.
- `ModuleManifest` does not compare itself with your `package.json`.

## Where it runs

- `@caisson-sh/registry-schema`: Node and Bun. It does not work in a browser bundle, because it can read files.
- It needs no database, network or account. Its only dependency is `zod`.

## Status

Version 0.7.0, not released yet. npm has 0.6.0, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
