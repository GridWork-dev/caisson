# Changelog of @caisson-sh/field-crypto

## 2.0.0

Major release with security fixes. Read the first point before you update.

### BREAKING

- **Data sealed with a key of zeros.** `DerivedKeyProvider` and `LocalKmsClient` kept your key buffer instead of a copy. If your code overwrote that buffer after creating the object, everything after that was sealed with a key of 32 zero bytes, which anyone can compute. Affected: only code that calls `fill(0)` or similar on the buffer it passed to `new DerivedKeyProvider(...)` or `new LocalKmsClient(...)`. `DerivedKeyProvider.fromEnv()` is safe. The library now keeps its own copy, so **those fields no longer open after the update**. What to do, before you delete anything:

  ```ts
  import {
    decryptField,
    deriveTenantKey,
    derivedContext,
    encryptField,
    openField,
    sealField,
    type SyncFieldKeyProvider,
    TenantFieldCrypto,
  } from "@caisson-sh/field-crypto";

  // salt: the one you use. If you overwrote its buffer too, take Buffer.alloc(32).
  const zeroKey = (tenantId: string, version: number) =>
    deriveTenantKey(Buffer.alloc(32), salt, version, tenantId);
  const zero: SyncFieldKeyProvider = {
    deriveKey: zeroKey,
    keyFor: async (tenantId, version) => zeroKey(tenantId, version),
    currentVersionSync: () => 1, // the key version you used
    currentVersion: async () => 1,
  };

  // Fields of TenantFieldCrypto
  const plain = await new TenantFieldCrypto(zero).decryptField(
    tenantId,
    sealed,
    column,
  );
  const again = await new TenantFieldCrypto(real).encryptField(
    tenantId,
    plain,
    column,
  );

  // Encrypted columns
  const value = openField(derivedContext(zero, tenantId), column, stored);
  const moved = sealField(derivedContext(real, tenantId), column, value);

  // Fields that encryptField bound to a row
  const text = decryptField(
    derivedContext(zero, tenantId),
    column,
    rowId,
    bound,
  );
  const rebound = encryptField(
    derivedContext(real, tenantId),
    column,
    rowId,
    text,
  );
  ```

  `real` is your normal provider with the real key. `LocalKmsClient` wrapped its stored keys with zeros instead. This opens both kinds, and makes a new key for what you seal from now on:

  ```ts
  import { createHash, hkdfSync } from "node:crypto";
  import {
    aesGcm,
    buildAad,
    type KmsClient,
    KmsKeyProvider,
    LocalKmsClient,
    TenantFieldCrypto,
  } from "@caisson-sh/field-crypto";

  const kekSalt = createHash("sha256")
    .update("caisson-local-kms-kek/v1")
    .digest();
  const unwrapWithZeros = (scope: string, key: Buffer) =>
    aesGcm.decrypt(
      Buffer.from(
        hkdfSync("sha256", Buffer.alloc(32), kekSalt, `kek:${scope}`, 32),
      ),
      {
        nonce: key.subarray(0, 12),
        ciphertext: key.subarray(12, -16),
        tag: key.subarray(-16),
      },
      buildAad("kms", 0, `dek-wrap:${scope}`),
    );
  const local = new LocalKmsClient(masterKey); // the real key
  const kms: KmsClient = {
    generateDataKey: (scope) => local.generateDataKey(scope),
    scheduleKeyDeletion: (scope) => local.scheduleKeyDeletion(scope),
    decryptDataKey: (scope, key) =>
      local.decryptDataKey(scope, key).catch(() => unwrapWithZeros(scope, key)),
  };

  const provider = new KmsKeyProvider(kms, store); // your WrappedKeyStore
  await provider.provision(tenantId); // the next key version, wrapped with the real key
  const fields = new TenantFieldCrypto(provider);
  const again = await fields.encryptField(
    tenantId,
    await fields.decryptField(tenantId, sealed, column),
    column,
  );
  ```

  When every field is sealed again, use `local` alone. Treat every field that opens with zeros as disclosed to anyone who saw the stored values.

- **A key of 32 zero bytes is refused,** also by `fromEnv()` and `LocalKmsClient`. What to do: set a random key, for example from `openssl rand -hex 32`. Data that was sealed with zeros comes back in the way above.

### Fixed

- The AWS and Google clients sent the tenant id as the name of the cloud key, so your configured key was never used. What to do: next to `keyId` pass `scopeKeyId` (AWS), or next to `cryptoKeyName` pass `scopeCryptoKeyName` (Google). Both are functions `(tenantId: string) => string` that return the name of the cloud key. For one key for all tenants: `scopeKeyId: () => keyId`. Without the function nothing changes. A key that all tenants share is not deleted when you erase one tenant.
- `withFieldCryptoContext(context, () => db.select().from(table))` always threw. It works now.

Earlier versions: see the changelog inside the package on npm.
