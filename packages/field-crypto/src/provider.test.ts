// The providers must not depend on what a caller does with its key buffers afterwards.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ConfigError } from "@caisson-sh/kernel";
import { derivedContext, openField, sealField } from "./column.ts";
import { TenantFieldCrypto } from "./crypto.ts";
import { deriveTenantKey } from "./derive.ts";
import { LocalKmsClient } from "./kms.ts";
import { DerivedKeyProvider, type SyncFieldKeyProvider } from "./provider.ts";

describe("a caller that wipes its key buffers after construction", () => {
  test("DerivedKeyProvider goes on with the real master key and salt", () => {
    const masterKey = randomBytes(32);
    const salt = randomBytes(32);
    const expected = deriveTenantKey(masterKey, salt, 1, "acct_a");
    const provider = new DerivedKeyProvider(masterKey, salt);
    masterKey.fill(0);
    salt.fill(0);
    expect(provider.deriveKey("acct_a", 1).equals(expected)).toBe(true);
  });

  test("LocalKmsClient goes on with the real master key", async () => {
    const masterKek = randomBytes(32);
    const reference = new LocalKmsClient(Buffer.from(masterKek));
    const client = new LocalKmsClient(masterKek);
    masterKek.fill(0);
    const { plaintextKey, wrappedKey } = await client.generateDataKey("acct_a");
    const opened = await reference.decryptDataKey("acct_a", wrappedKey);
    expect(opened.equals(plaintextKey)).toBe(true);
  });
});

describe("an all-zero master key", () => {
  test("is refused by DerivedKeyProvider, also from the environment", () => {
    const salt = randomBytes(32);
    expect(() => new DerivedKeyProvider(Buffer.alloc(32), salt)).toThrow(
      ConfigError,
    );
    expect(() =>
      DerivedKeyProvider.fromEnv({
        MASTER_FIELD_KEY: "00".repeat(32),
        FIELD_CRYPTO_SALT: salt.toString("hex"),
      }),
    ).toThrow(ConfigError);
  });

  test("is refused by LocalKmsClient", () => {
    expect(() => new LocalKmsClient(Buffer.alloc(32))).toThrow(ConfigError);
  });

  // Earlier versions sealed with it when the caller had wiped the buffer. Those fields must stay
  // readable, or an upgrade would lose them. This is the way back that the changelog describes.
  test.each([
    ["the salt was kept", randomBytes(32)],
    ["the salt was wiped as well", Buffer.alloc(32)],
  ])(
    "its fields are opened and sealed again with the real key (%s)",
    async (_name, salt) => {
      const wipedKey = (tenantId: string, keyVersion: number): Buffer =>
        deriveTenantKey(Buffer.alloc(32), salt, keyVersion, tenantId);
      const wiped: SyncFieldKeyProvider = {
        deriveKey: wipedKey,
        keyFor: async (tenantId, keyVersion) => wipedKey(tenantId, keyVersion),
        currentVersionSync: () => 1,
        currentVersion: async () => 1,
      };
      const real = new DerivedKeyProvider(randomBytes(32), randomBytes(32));

      // Fields of TenantFieldCrypto.
      const before = new TenantFieldCrypto(wiped);
      const after = new TenantFieldCrypto(real);
      const sealed = await before.encryptField("acct_a", "note", "p.notes");
      const plain = await before.decryptField("acct_a", sealed, "p.notes");
      const again = await after.encryptField("acct_a", plain, "p.notes");
      expect(await after.decryptField("acct_a", again, "p.notes")).toBe("note");
      await expect(
        after.decryptField("acct_a", sealed, "p.notes"),
      ).rejects.toThrow();

      // Encrypted columns.
      const old = derivedContext(wiped, "acct_a");
      const now = derivedContext(real, "acct_a");
      const column = sealField(old, "p.ssn", "424-00-1234");
      const moved = sealField(now, "p.ssn", openField(old, "p.ssn", column));
      expect(openField(now, "p.ssn", moved)).toBe("424-00-1234");
      expect(() => openField(now, "p.ssn", column)).toThrow();
    },
  );
});
