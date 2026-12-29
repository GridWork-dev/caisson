# @caisson-sh/local-store

Search over your own documents in one local SQLite file, by words and by meaning at the same time, for TypeScript apps that run on Bun.

## Install

```sh
npm install @caisson-sh/local-store
npm install --save-dev @types/bun
```

Runs on Bun only, not in Node and not in a browser. For browsers there is `@caisson-sh/local-store/browser`, which only merges result lists.

## Example

An embedding is a list of numbers that stands for the meaning of a text. You get it from a model of your choice. Here the numbers are made up:

```ts
import { LocalStore } from "@caisson-sh/local-store";

// In memory for the demo. Pass `path` to keep the data in a file.
const store = LocalStore.open({ dim: 3 });

store.upsertMany([
  {
    id: "refunds",
    text: "Refunds are paid within 14 days",
    embedding: [0.9, 0.1, 0],
  },
  {
    id: "returns",
    text: "Send the item back in its box",
    embedding: [0.8, 0.2, 0],
  },
  { id: "parking", text: "Parking is behind the office", embedding: [0, 0, 1] },
]);

const words = store.hybridSearch({ queryText: "refunds" });
console.log("words only:", words.map((hit) => hit.id).join(", "));

const both = store.hybridSearch({
  queryText: "refunds",
  queryVector: [1, 0, 0],
  limit: 2,
});
console.log("words and meaning:", both.map((hit) => hit.id).join(", "));

store.close();
```

Prints:

```text
words only: refunds
words and meaning: refunds, returns
```

## What it gives you

- `LocalStore`: `open`, `upsert`, `upsertMany`, `hybridSearch`, `list` and `close`. Search returns ids and scores, best first. Without a query vector it searches by words only.
- `tenantDbPath`: the path of one database file per tenant (one customer's data), to pass to `LocalStore.open`. An id with `..` or a slash throws. Use lowercase ids: on macOS and Windows, `Acme` and `acme` are normally the same file. The folder must exist.
- `Embedder`, `embedOrSkip`: the shape of an embedding function, and a call that throws when the result has the wrong length.
- `guardEmbedder`: replaces known key and password patterns in a text with `[REDACTED]` before your embedder sees it.
- `createCloudEmbedder`: a small HTTPS embedder with the same filter. It refuses private network addresses.
- `parseMemoryItem`, `decideWrite`, `planGc`: rules for notes with an age: spot a repeated note, set an expiry, list what to drop. They only return a decision and do not touch the store.
- `fuseByRrf`: merges several ranked lists into one with reciprocal rank fusion (an item scores more the higher it ranks in each list).

## What it does not do

- It does not encrypt. The SQLite file holds your texts and vectors in plain form. Protect the file with disk encryption and file permissions.
- It does not save anything by default. `LocalStore.open` without `path` keeps the data in memory until you close it.
- It has no delete. To remove a document, build a new file without it.
- It does not tell you when vector search fails. You get the word results without an error. A file opened with another `dim` throws. Vector search ranks at most 4,096 candidates.
- It does not drop weak matches. Vector search returns the nearest documents even when none is related. Scores come from the rank, so they do not show how close a match is.
- Word search matches whole words. "refund" does not find "refunds".
- It does not check who is asking. Take the tenant id from a signed-in session.
- It does not filter the text it stores, and the filter for embedders does not look for names, email addresses or other personal data.
- `createCloudEmbedder` accepts only the answer `{ "embedding": [...] }`. For other services, wrap your own `Embedder` in `guardEmbedder`.
- On macOS, open a local-store file before any other Bun SQLite connection: it needs the SQLite from Homebrew.

## Where it runs

- `@caisson-sh/local-store`: Bun only, because it uses `bun:sqlite`. It loads the [sqlite-vec](https://www.npmjs.com/package/sqlite-vec) extension, which has builds for Linux and macOS (x64 and arm64) and Windows (x64).
- On macOS, install SQLite with Homebrew first, because the system one cannot load extensions. Open a `LocalStore` before any other `bun:sqlite` database.
- `@caisson-sh/local-store/browser`: Bun, Node and browsers. It has `fuseByRrf` and `RRF_K`, and no database.
- `@caisson-sh/local-store/ui`: `StoreSearch`, a React search box and result table. You run the search and pass in the results. It needs `react` 19, `react-dom` 19 and [@caisson-sh/ui](../ui/README.md). It ships as TypeScript source, so your build must compile it.

## Status

Version 2.0.0, not released yet. npm has 1.1.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
