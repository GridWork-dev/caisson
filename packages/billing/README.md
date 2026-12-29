# @caisson-sh/billing

Checks that a payment webhook (the HTTP call a payment provider sends when something happens) really came from Stripe, Paddle, LemonSqueezy or Polar.

There are two billing packages. Install this one if you only need the signature check or the shared types. If you want to sell something, install [billing-orchestration](../billing-orchestration/README.md): it uses this package to check the signature, then reads the event, creates checkouts and skips repeated webhooks. Its webhook reading does not work for Polar.

## Install

```sh
npm install @caisson-sh/billing
```

Runs on a server (Node or Bun), not in a browser.

## Example

```ts
import { createHmac } from "node:crypto";
import { verifyStripeWebhook } from "@caisson-sh/billing";

const secret = "whsec_example"; // in an app: your webhook secret from Stripe

// Stand-in for Stripe: sign a body the way Stripe does.
const rawBody = JSON.stringify({ id: "evt_1", type: "invoice.paid" });
const time = Math.floor(Date.now() / 1000);
const signature = createHmac("sha256", secret)
  .update(`${time}.${rawBody}`)
  .digest("hex");
const header = `t=${time},v1=${signature}`;

function check(label: string, body: string) {
  try {
    verifyStripeWebhook(body, header, secret);
    console.log(`${label}: accepted`);
  } catch (error) {
    console.log(
      `${label}: ${error instanceof Error ? error.message : "rejected"}`,
    );
  }
}

check("real body", rawBody);
check("changed body", rawBody.replace("evt_1", "evt_2"));
check("same webhook again", rawBody);
```

Prints:

```text
real body: accepted
changed body: Invalid Stripe signature
same webhook again: accepted
```

The last line is on purpose: a valid signature does not tell you whether you have seen the webhook before.

## What it gives you

- `verifyStripeWebhook`: takes the raw body, the `Stripe-Signature` header and your secret. It returns nothing when the signature is right and throws `AuthnError` (HTTP status 401) when it is not.
- `verifyPaddleWebhook`: the same for the `Paddle-Signature` header.
- `verifyLemonSqueezyWebhook`: the same for the `X-Signature` header.
- `verifyPolarWebhook`: the same for Polar. Polar sends three headers, so join them first: `webhook-id`, `webhook-timestamp` and `webhook-signature`, with a dot between them.
- `DomainBillingEventSchema`, `DomainBillingEvent`: a [Zod](https://www.npmjs.com/package/zod) schema and type for one common event shape: purchase, invoice paid, refund, chargeback, and subscription created, updated or canceled.
- `BillingProvider`, `CheckoutInput`, `StripeConfig`, `PaddleConfig`, `LemonSqueezyConfig`, `PolarConfig`: types only. The code behind them is in billing-orchestration.

## What it does not do

- It does not notice repeated webhooks. Providers send the same one again when your server is slow or fails. Store the event id and skip the ones you have handled.
- It limits the age of a webhook only where the provider signs a time: 300 seconds for Stripe and Polar, 5 seconds for Paddle. Keep your server clock right, or pass `{ toleranceSec: 60 }` as the last argument. LemonSqueezy signs no time, so an old webhook still passes.
- An empty secret throws `ConfigError`, for all four providers.
- It needs the body exactly as it arrived, as text. If your framework has parsed the JSON already, the check fails.
- Pass a Polar secret as Polar shows it.
- It does not turn a webhook into a `DomainBillingEvent`, and it does not check or convert money units. Amounts in the schema are whole numbers of 0 or more, meant as the smallest unit of the currency: `4900` is 49.00 US dollars.
- It does not call a provider, create a checkout or store anything.

## Where it runs

- `@caisson-sh/billing`: Node and Bun. It does not work in a browser bundle, and a webhook secret does not belong there. No database, no network calls, no provider SDK.

## Status

Version 0.6.12, not released yet. npm has 0.6.11, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
