# @caisson-sh/field-crypto

Encrypts single database fields (a tax number, a diagnosis, an API token) with a separate key for each customer, for TypeScript apps that keep many customers in one Postgres database.

## Install

```sh
npm install @caisson-sh/field-crypto
```

Runs on a server (Node or Bun). For browsers there is `@caisson-sh/field-crypto/browser`.

## Example

```ts
import { randomBytes } from "node:crypto";
import {
  DerivedKeyProvider,
  TenantFieldCrypto,
} from "@caisson-sh/field-crypto";

// Random keys for the demo. In an app, use DerivedKeyProvider.fromEnv().
const provider = new DerivedKeyProvider(randomBytes(32), randomBytes(32));
const fields = new TenantFieldCrypto(provider);

const stored = await fields.encryptField(
  "tenant-a",
  "123-45-6789",
  "patient.ssn",
);
console.log("stored text contains the number:", stored.includes("6789"));
console.log(
  "tenant-a reads:",
  await fields.decryptField("tenant-a", stored, "patient.ssn"),
);

try {
  await fields.decryptField("tenant-b", stored, "patient.ssn");
} catch {
  console.log("tenant-b cannot read it");
}
```

Prints:

```text
stored text contains the number: false
tenant-a reads: 123-45-6789
tenant-b cannot read it
```

With [Drizzle](https://www.npmjs.com/package/drizzle-orm) (`npm install drizzle-orm`), a column can encrypt on write and decrypt on read. It throws if no tenant is set:

```ts
import { pgTable, uuid } from "drizzle-orm/pg-core";
import {
  DerivedKeyProvider,
  derivedContext,
  encryptedColumn,
  withFieldCryptoContext,
} from "@caisson-sh/field-crypto";

export const patients = pgTable("patients", {
  id: uuid("id").primaryKey(),
  ssn: encryptedColumn("patient.ssn")("ssn"),
});

const provider = DerivedKeyProvider.fromEnv();

export function asTenant<T>(
  tenantId: string,
  work: () => Promise<T>,
): Promise<T> {
  return withFieldCryptoContext(derivedContext(provider, tenantId), work);
}
```

## What it gives you

- `TenantFieldCrypto`: `encryptField` and `decryptField` for one tenant and one column. Values are AES-256-GCM, stored as base64 text that names its own key version.
- `encryptField`, `decryptField`: the same, also tied to one row. A value copied to another row no longer decrypts. The first argument is `derivedContext(provider, tenantId)`.
- `encryptedColumn`, `withFieldCryptoContext`: the Drizzle column and the tenant it runs for.
- `DerivedKeyProvider`: derives each tenant's key from one master key. No key table needed. It copies the key you pass, so you can overwrite your own copy.
- `KmsKeyProvider`: stored keys per tenant, wrapped by a cloud key service. Clients: `createAwsKmsClient`, `createGcpKmsClient`, `createAzureKeyVaultKmsClient`. For AWS and Google, say which cloud key belongs to a tenant with `scopeKeyId` or `scopeCryptoKeyName`. Without it the tenant id itself is sent as the key name.
- `withKmsFieldCryptoContext`: unwraps a tenant's keys for one request and overwrites them afterwards.
- `PgWrappedKeyStore`, `FIELD_CRYPTO_KEY_SCHEMA_SQL`: Postgres storage for the wrapped keys.
- `KeyVersionRegistry`: moves a tenant to a new key version. Old values stay readable.
- `cryptoShred`: asks the key service to delete a tenant's key and returns what the service confirmed.

## What it does not do

- It does not store your keys. `DerivedKeyProvider.fromEnv()` reads `MASTER_FIELD_KEY` and `FIELD_CRYPTO_SALT`, 64 hex characters each. Make them once (`openssl rand -hex 32`), store them outside the database and back them up. If either is lost, the data is lost. A key of 32 zero bytes throws.
- It does not remember a key rotation by default. `KeyVersionRegistry` holds versions in memory, so pass your own store or new writes go back to version 1 after a restart.
- It does not re-encrypt old rows. A row moves to the new key when you next write it.
- It cannot delete one tenant's derived key. For that you need `KmsKeyProvider`. A cloud deletion often has a waiting period, and the receipt says so.
- `TenantFieldCrypto` and `encryptedColumn` do not notice a value moved between rows of the same column. Use the row functions where that matters.
- Encrypted fields cannot be searched, sorted or checked for uniqueness in SQL. Their length still shows.
- It does not keep people of different tenants apart if they have the same id. With a subject id as key scope, both share one key, and erasing the person in one tenant destroys the data in the other for good. Use an id that is unique across all tenants, for example tenant id plus subject id.
- It does not create cloud keys or the key tables. Create one cloud key per tenant (Azure takes its name from `scopeKeyName`), and run `FIELD_CRYPTO_KEY_SCHEMA_SQL` once in a migration.
- It does not separate tenants in the database. Pair it with [tenancy-rls](../tenancy-rls/README.md), and use `PgWrappedKeyStore` inside its `withTenant`. The key tables expect a database role named `app`.

## Where it runs

- `@caisson-sh/field-crypto`: Node 20.12 or newer, and Bun. It does not work in a browser bundle. It installs the AWS, Azure and Google key service clients and `drizzle-orm`.
- `@caisson-sh/field-crypto/browser`: also browsers, through WebCrypto. It has key derivation, seal, open and the storage format, and no key services or database code. Both sides read each other's values. Do not ship a master key to a browser.
- Postgres is needed only for the column and the key tables. Cloud credentials are needed only for `KmsKeyProvider`.

## Status

Version 2.0.0, as on npm. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
