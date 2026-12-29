// The rule: an old signature never passes, also when the tolerance is not a number, for example
// `Number(process.env.WEBHOOK_TOLERANCE)` with the variable not set.
import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { AuthnError } from "@caisson-sh/kernel";
import {
  verifyPaddleWebhook,
  verifyPolarWebhook,
  verifyStripeWebhook,
} from "./index.ts";

const BODY = '{"id":"evt_old"}';
const T = 1_700_000_000;
const SECRET = Buffer.from("secret-secret").toString("base64");
const sign = (key: string | Buffer, text: string, as: "hex" | "base64") =>
  createHmac("sha256", key).update(text).digest(as);
const polarKey = Buffer.from(SECRET, "base64");

const verifiers = {
  Stripe: [
    verifyStripeWebhook,
    `t=${T},v1=${sign(SECRET, `${T}.${BODY}`, "hex")}`,
  ],
  Paddle: [
    verifyPaddleWebhook,
    `ts=${T};h1=${sign(SECRET, `${T}:${BODY}`, "hex")}`,
  ],
  Polar: [
    verifyPolarWebhook,
    `msg_1.${T}.v1,${sign(polarKey, `msg_1.${T}.${BODY}`, "base64")}`,
  ],
} as const;

for (const [provider, [verify, header]] of Object.entries(verifiers)) {
  test(`${provider}: a tolerance that is not a number refuses`, () => {
    const at = (now: number, toleranceSec: number) => () =>
      verify(BODY, header, SECRET, { now, toleranceSec });
    expect(at(T + 60, 60)).not.toThrow();
    expect(at(T + 61, 60)).toThrow(AuthnError);
    expect(at(T + 86_400, Number.NaN)).toThrow(AuthnError);
  });
}
