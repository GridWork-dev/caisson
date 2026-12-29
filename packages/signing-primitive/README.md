# @caisson-sh/signing-primitive

Signs a JSON report with a private key per customer, so that a reader who knows the public key can check who signed it and that it has not changed, for TypeScript apps that hand evidence to an auditor or a customer.

## Install

```sh
npm install @caisson-sh/signing-primitive
```

The main entry runs on a server (Node or Bun), not in a browser. `@caisson-sh/signing-primitive/browser` checks signatures in a browser.

## Example

```ts
import { randomBytes } from "node:crypto";
import {
  Ed25519Signer,
  signEvidencePack,
  verifyEvidenceSignature,
} from "@caisson-sh/signing-primitive";

const report = {
  quarter: "2026-Q3",
  openFindings: 2,
  // The newest hash of your audit log, so the report names one state of the log.
  chainAnchor: { tipHash: "a".repeat(64) },
};

// A random key for the demo. In an app, load 32 secret bytes from your key store.
const signer = new Ed25519Signer("tenant-a/2026", randomBytes(32));
const trustedKey = Buffer.from(await signer.publicKey()).toString("hex");
const signature = await signEvidencePack(signer, report);

const changed = { ...report, openFindings: 0 };
const check = (what: typeof report, by: typeof signature) =>
  verifyEvidenceSignature(what, by, trustedKey);
console.log("original:", await check(report, signature));
console.log("changed:", await check(changed, signature));

// Anyone can sign the changed report again, with a key of their own.
const attacker = new Ed25519Signer("tenant-a/2026", randomBytes(32));
const forged = await signEvidencePack(attacker, changed);
console.log("signed again by someone else:", await check(changed, forged));
```

Prints:

```text
original: true
changed: false
signed again by someone else: false
```

## What it gives you

- `Ed25519Signer`: holds one 32-byte private key and signs with Ed25519 (a public-key signature method). It throws if the key has the wrong length.
- `signEvidencePack`: signs any JSON object that has `chainAnchor.tipHash`. The signature comes back as a separate object, and your report stays as it was. The order of keys in the report does not matter.
- `verifyEvidenceSignature`: checks a report against a signature and the public key you expect, as bytes or hex. It returns `false` for a bad signature or one by another key. It throws if you leave the key out.
- `evidenceSignablePayload`: the exact bytes that are signed, for a check in another language.
- `Signer`: the interface to implement if your key lives in a cloud key service.
- `TimestampAuthority`: the interface for a time-stamping service (an outside party that confirms a signature existed at a given time).
- `Ed25519PhSigner`: signs in the variant that the public log Sigstore Rekor accepts. `Ed25519PhSigner.fromEnv()` reads the key from `CAISSON_REKOR_ANCHORING_KEY`. [audit-worm](../audit-worm/README.md) does the sending.

## What it does not do

- It does not know whose key is the right one. Get the signer's public key from a source you trust and store it. Never take it from `signature.publicKey`: whoever forges a signature writes that too.
- The signature does not cover `keyId` or the timestamp. Anyone can change both, and the check still returns `true`.
- It does not show that the report is correct, complete or recent, only that this key signed these contents.
- It does not check the audit log. Any text is accepted as `tipHash`. Compare it with your log yourself.
- It does not prove a time. No client for a real time-stamping service is included. `StubTimestampAuthority` is a stand-in for tests and says 1970 unless you give it a date.
- `timestampCountersignsSignature` only compares the hash in the token with the hash of the signature. It does not check the token, the service's certificate or the time, so a hand-written token passes. Validate real tokens with other software.
- It has no check for signatures made by `Ed25519PhSigner`, and `signEvidencePack` refuses that signer.
- Values that JSON cannot hold change before signing: `undefined` is dropped and `NaN` becomes `null`.
- It does not create, store, rotate or revoke keys. `Ed25519Signer` keeps its key in the memory of your process.
- It does not make the sealed files that [verify-pack](../verify-pack/README.md) reads. That is a different format.
- It helps you produce evidence. It does not certify you or make you compliant with any standard.

## Where it runs

- `@caisson-sh/signing-primitive`: Node 20.12 or newer, and Bun. It does not work in a browser bundle.
- `@caisson-sh/signing-primitive/browser`: also browsers, through WebCrypto. It has the checks and the test stand-in, and leaves out the signers on purpose. Its timestamp check is `timestampCountersignsSignatureAsync`.
- It needs no database, no network and no peer dependency.

## Status

Version 0.5.0, as on npm. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
