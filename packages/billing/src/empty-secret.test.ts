// The rule: a webhook is only accepted under a secret someone has set. An empty secret is a setup
// error, also when the signature matches the empty key.
import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { ConfigError } from "@caisson-sh/kernel";
import {
  verifyLemonSqueezyWebhook,
  verifyPaddleWebhook,
  verifyPolarWebhook,
  verifyStripeWebhook,
} from "./index.ts";

const BODY = '{"id":"evt_forged"}';
const T = 1_700_000_000;
const sign = (
  key: string | Buffer,
  text: string,
  encoding: "hex" | "base64" = "hex",
) => createHmac("sha256", key).update(text).digest(encoding);

/** Each forged header is correctly signed with exactly the key the verifier would use. */
const forgeries: Record<string, (secret: string) => void> = {
  Stripe: (secret) =>
    verifyStripeWebhook(
      BODY,
      `t=${T},v1=${sign(secret, `${T}.${BODY}`)}`,
      secret,
      {
        now: T,
      },
    ),
  Paddle: (secret) =>
    verifyPaddleWebhook(
      BODY,
      `ts=${T};h1=${sign(secret, `${T}:${BODY}`)}`,
      secret,
      {
        now: T,
      },
    ),
  LemonSqueezy: (secret) =>
    verifyLemonSqueezyWebhook(BODY, sign(secret, BODY), secret),
  Polar: (secret) => {
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    verifyPolarWebhook(
      BODY,
      `msg_1.${T}.v1,${sign(key, `msg_1.${T}.${BODY}`, "base64")}`,
      secret,
      { now: T },
    );
  },
};

describe("an empty webhook secret is refused", () => {
  for (const [provider, verify] of Object.entries(forgeries)) {
    test(provider, () => {
      expect(() => verify("")).toThrow(ConfigError);
      expect(() => verify("  ")).toThrow(ConfigError);
      expect(() => verify("c2VjcmV0LXNlY3JldA==")).not.toThrow();
    });
  }

  test("Polar: a secret that is only the prefix, or decodes to nothing", () => {
    expect(() => forgeries.Polar?.("whsec_")).toThrow(ConfigError);
    expect(() => forgeries.Polar?.("!!!")).toThrow(ConfigError);
    // Three bytes that are spaces: `createPolarBilling` takes it at startup, so the webhook must too.
    expect(() => forgeries.Polar?.("whsec_ICAg")).not.toThrow();
  });
});
