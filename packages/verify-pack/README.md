# @caisson-sh/verify-pack

Checks an exported audit log file (an "evidence pack") against the public key of whoever made it, for an auditor or customer who does not want to rely on the maker's own software. It only reads the pack format of [kernel](../kernel/README.md).

## Install

```sh
npm install @caisson-sh/verify-pack @caisson-sh/kernel
```

Runs on a server or your own computer (Node or Bun), not in a browser. The kernel package is needed only to make a pack, as in the example.

## Example

From the command line, with the fingerprint (SHA-256 of the public key) that the maker gave you separately:

```sh
CAISSON_VERIFY_PACK_KEY_SHA256="<64 hex characters>" npx @caisson-sh/verify-pack pack.json
```

From code. The first part makes a small pack so that there is something to check:

```ts
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  anchorSignatureEnvelopeBytes,
  buildRowReceipt,
} from "@caisson-sh/kernel/audit-verify";
import * as evidence from "@caisson-sh/kernel/evidence";
import { anchorChain, chainEntry } from "@caisson-sh/kernel/node";
import { verifyEvidencePack } from "@caisson-sh/verify-pack";

// The maker: one log entry, signed, then the whole pack signed.
const now = new Date("2026-10-01T09:00:00Z");
const accountId = "11111111-1111-4111-8111-111111111111";
const keyId = "demo-key";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const keyBytes = publicKey.export({ format: "der", type: "spki" });
const signed = (bytes: Uint8Array) =>
  sign(null, bytes, privateKey).toString("base64");

const entry = chainEntry(null, { event: "export", by: "user-7" });
const anchor = {
  ...anchorChain([entry]),
  sigV: 2 as const,
  sigAccountId: accountId,
};
const receipt = buildRowReceipt({
  entry,
  anchorForRow: {
    ...anchor,
    keyId,
    sig: signed(anchorSignatureEnvelopeBytes(anchor, accountId)),
  },
  redacted: false,
  checks: { linkRecompute: "pass", anchorEquality: "pass" },
  verifiedAt: now.toISOString(),
  includeAnchorProvenance: true,
});
const meta = {
  tenantId: "tenant-a",
  chainLength: 1,
  now,
  chainVerification: { valid: true, brokenAt: null },
  anchorAuth: { keyId, publicKeySpkiBase64: keyBytes.toString("base64") },
};
const manifest = evidence.evidencePackManifestForInput({
  receipts: [receipt],
  meta,
});
const sig = signed(
  evidence.evidencePackSealPayloadBytes({ manifest, accountId }),
);
const packSeal = { v: 2 as const, keyId, accountId, sig };
const pack = evidence.buildEvidencePack({
  receipts: [receipt],
  meta: { ...meta, packSeal },
});

// The reader: check the pack, then a copy with one word changed.
const trust = {
  expectedPublicKeySha256: createHash("sha256").update(keyBytes).digest("hex"),
};
const files = pack.files.map((f) => ({
  ...f,
  contents: f.contents.replace("user-7", "user-8"),
}));
for (const input of [pack, { ...pack, files }]) {
  const result = await verifyEvidencePack(input, trust);
  console.log(result.ok ? "ok" : result.errors.join("; "));
}
```

Prints:

```text
ok
file set does not match the signed manifest
```

## What it gives you

- `verifyEvidencePack`: takes the parsed JSON and the fingerprint you trust. It returns `ok`, `errors` and one result per log entry. A bad pack gives `ok: false`, not an exception, so check `ok`.
- `verify-pack`: the same check as a command. Exit code 0 means it passed, 1 that it failed, 2 that the file name or the fingerprint is missing.
- `MAX_PACK_INPUT_BYTES`: the largest file the command reads, 32 MB.

`ok: true` means all of this: every file in the pack matches the signed list of files, the key you named signed that list, the entries run from the first to the stated last one without a gap, each unmasked entry matches its hash, and the same key signed the state of the log after each entry.

## What it does not do

- It does not show that the log is true or complete. Whoever holds the private key can leave events out, or build and sign a different log.
- It does not notice an old pack. One from last year still passes. Read `generatedAt` in `receipts.json` and ask for a current one.
- It does not tell you whose log it is. A valid pack about another customer of the same maker passes too. Read `tenantId` in `receipts.json` yourself.
- Masked entries (`redacted: true`) pass although their text cannot be checked against the original. Their row says `linkRecompute: "na"`.
- It does not know the right key. Get the fingerprint from the maker by another route, never from the pack. It has 64 hex characters. One pack has one signing key: a log signed with several keys in turn cannot be checked with one of them.
- It does not read other formats: not the ZIP file from [compliance-core](../compliance-core/README.md), and not signatures from [signing-primitive](../signing-primitive/README.md). A pack without a signature fails, and so does one that was built across a change of the signing key.
- It does not make packs. You build and sign them with the kernel functions in the example. No Caisson package does the signing step for you.
- It rejects packs with more than 16 MB in one file, 24 MB in total, 64 files or 100,000 entries. The log is one file, so 16 MB is its limit. A larger one gives the error "incomplete or malformed", as a damaged pack does.
- A pass is evidence that a file is unchanged. It is not an audit opinion, does not certify anyone and does not make anyone compliant.

## Where it runs

- `@caisson-sh/verify-pack` and the `verify-pack` command: Node and Bun. It does not work in a browser bundle.
- It needs no network, no database and no peer dependency. It runs no code from the pack.

## Status

Version 0.2.6, not released yet. npm has 0.2.5, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
