# Changelog of @caisson-sh/signing-primitive

## 0.5.0

Security release with a breaking change.

### BREAKING

- **`verifyEvidenceSignature` needs the public key you expect, as its third argument.** Before, it used the key inside the signature. Anyone could change a report, sign it again with a key of their own, and get `true`. Affected: everyone who did not compare the key themselves. What to do: call `verifyEvidenceSignature(report, signature, publicKey)` with the signer's key as 32 bytes or hex, from a source you trust. Never pass `signature.publicKey`. Without the key the call throws `ValidationError`.

  ```ts
  import {
    Ed25519Signer,
    verifyEvidenceSignature,
  } from "@caisson-sh/signing-primitive";

  // Once, where you sign: write the public key into your settings. It is not a secret.
  const signer = new Ed25519Signer("audit-2026", secretKey);
  const publicKey = Buffer.from(await signer.publicKey()).toString("hex");

  // Where you check: the key from your settings.
  const genuine = await verifyEvidenceSignature(report, signature, publicKey);
  ```

### Also fixed

- Some special weak public keys accept one signature for every report, so a signer could later deny a signature. They are now refused.
- A key named `__proto__` that was added after signing was not noticed. It is now part of the signature. A report that had such a key when it was signed must be signed again.
- `signEvidencePack` accepted an `Ed25519PhSigner` and returned a signature that can never be checked. It now throws.

Earlier versions: see the changelog inside the package on npm.
