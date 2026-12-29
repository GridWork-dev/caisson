# @caisson-sh/local-sync

Records changes made on each device and merges them into one result, for TypeScript apps that keep their data in a local SQLite file and work offline. You bring the connection between the devices.

## Install

```sh
npm install @caisson-sh/local-sync
npm install --save-dev @types/bun
```

Recording changes (`ChangesetLog`) needs Bun. Merging them works in Bun, Node and browsers.

## Example

```ts
import { Database } from "bun:sqlite";
import { ChangesetLog, reconcileReplicas } from "@caisson-sh/local-sync";

let time = 1000; // a fixed clock for the demo; the default is Date.now
const now = () => time;
const phone = ChangesetLog.open(new Database(":memory:"), "acme", { now });
const laptop = ChangesetLog.open(new Database(":memory:"), "acme", { now });

phone.recordUpsert("notes", "n1", { text: "Buy milk" });
phone.recordUpsert("notes", "n2", { text: "Call Ada" });

time = 2000;
laptop.recordUpsert("notes", "n1", { text: "Buy oat milk" });
laptop.recordDelete("notes", "n2");

// Send this over your own connection and check it on arrival.
const received = phone.integrate(JSON.parse(JSON.stringify(laptop.capture(0))));

for (const row of reconcileReplicas([phone.capture(0), received])) {
  console.log(row.table, row.pk, JSON.stringify(row.values));
}
```

Prints:

```text
notes n1 {"text":"Buy oat milk"}
```

## What it gives you

- `ChangesetLog`: a log of changes in the SQLite file you open. `recordUpsert` and `recordDelete` add a change, `capture(n)` returns every change after number `n`. The log belongs to one tenant (one customer's data) and gets a random device id on first use. `integrate` checks changes from another device and moves this device's clock past them. It throws if the shape is wrong or they belong to another tenant. Call it in the transaction that applies them.
- `parseChangeset`: checks the shape of changes that arrive from another device, and throws if it is wrong.
- `reconcileReplicas`: merges the changes of any number of devices. The order you pass them in does not matter.
- `reconcileWithTombstones`: the same, plus tombstones (a record that a row was deleted), so an older edit that arrives late does not bring the row back. You store the tombstones.
- `gcTombstones`: returns the tombstones without those older than a time you choose.

Conflicts are decided per row. The change with the latest device time wins. If two times are equal, the higher device id wins, and on one device the later log number. A delete that wins removes the row. A newer edit brings it back.

## What it does not do

- It does not send, fetch or schedule anything, and it does not write to your tables. Call `recordUpsert` in the same transaction as your own write, and store the merged rows yourself. `SyncEngine` is only a type.
- It does not merge fields. If two devices edit different fields of one row, the losing edit is gone, and nothing reports it.
- It does not correct clocks. A device with a fast clock beats edits made later elsewhere. If a clock moves back, a device's new edit still sorts after its own older ones.
- It does not know who sent the changes. Device id, tenant id and time come from the sender. Changes more than five minutes ahead are refused. Sign-in, a safe connection and the check that the device id belongs to the sender are your job.
- It only sees the changes you pass in. Rows without a change in that input are missing from the result, just like deleted rows. Keep the changes of every device and merge them all. An old edit that arrives alone wins.
- It does not encrypt. The table `sync_changelog` holds full row values as plain JSON, also old versions and the last values of deleted rows. Nothing shortens it, so it grows with each change.
- It cannot tell copies apart. A copied or restored database file has the same device id and uses log numbers again. Then the result can depend on the order, and `capture(n)` can leave out new changes without an error. Start each device with a new file, also after a restore.
- `gcTombstones` does not check that every device has seen a delete. If you drop a tombstone too early, an old edit can bring the row back.

## Where it runs

- `@caisson-sh/local-sync`: the import works in Bun, Node 20.12 or newer, and a browser bundle.
- `ChangesetLog`: Bun only in practice. It expects a `Database` from `bun:sqlite` and is not made for `node:sqlite` or `better-sqlite3`.
- To give each tenant its own database file, see [local-store](../local-store/README.md).

## Status

Version 0.3.0, not released yet. npm has 0.2.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
