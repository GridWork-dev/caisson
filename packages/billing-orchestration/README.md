# @caisson-sh/billing-orchestration

Takes payments through Stripe, Paddle, LemonSqueezy or Polar: it creates checkouts, turns their webhooks (the HTTP calls they send you) into one common event shape, and skips webhooks you have already handled.

There are two billing packages, and this is the one to install for an app that sells something. It installs [billing](../billing/README.md), which checks webhook signatures and holds the shared types, and calls it for you. Use `billing` alone if a signature check is all you need.

## Install

```sh
npm install @caisson-sh/billing-orchestration @caisson-sh/tenancy-rls
npm install @electric-sql/pglite # only for the example
```

Runs on a server (Node or Bun), not in a browser; `@caisson-sh/billing-orchestration/browser` has only two small key helpers.

## Example

```ts
import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import {
  PROCESSED_EVENT_SCHEMA_SQL,
  createStripeBilling,
  processEvent,
} from "@caisson-sh/billing-orchestration";
import { withTenant } from "@caisson-sh/tenancy-rls";

const db = new PGlite(); // Postgres inside this process, for the demo
await db.exec("CREATE ROLE app NOLOGIN;");
await db.exec(PROCESSED_EVENT_SCHEMA_SQL);
const stripe = createStripeBilling({
  apiKey: "sk_example",
  webhookSecret: "whsec_example",
});

async function handleWebhook(rawBody: string, signature: string) {
  const event = stripe.verifyAndParse(rawBody, signature); // throws on a bad signature
  if (event?.type !== "purchase.completed") return;
  const result = await withTenant(db, event.accountId, (tx) =>
    processEvent(tx, event.sourceEventId, async () => {
      console.log(
        `${event.accountId} bought for ${event.amountTotal} ${event.currency}`,
      );
    }),
  );
  console.log("handled before:", result.alreadyProcessed);
}

// Stand-in for Stripe: sign one webhook and send it twice.
const session = {
  amount_total: 4900,
  currency: "usd",
  payment_intent: "pi_1",
  metadata: { account_id: "acct_a", price_id: "price_1" },
};
const body = JSON.stringify({
  id: "evt_1",
  type: "checkout.session.completed",
  data: { object: session },
});
const time = Math.floor(Date.now() / 1000);
const v1 = createHmac("sha256", "whsec_example")
  .update(`${time}.${body}`)
  .digest("hex");
await handleWebhook(body, `t=${time},v1=${v1}`);
await handleWebhook(body, `t=${time},v1=${v1}`);
await db.close();
```

Prints:

```text
acct_a bought for 4900 usd
handled before: false
handled before: true
```

## What it gives you

- `createStripeBilling`, `createPaddleBilling`, `createLemonSqueezyBilling`, `createPolarBilling`: one object per provider. `createCheckout` returns the URL to send the customer to. `verifyAndParse` checks the signature and returns an event, or `null` for webhooks it does not use.
- `parseStripeEvent`, `parsePaddleEvent`, `parseLemonSqueezyEvent`, `parsePolarEvent`: only the reading step, for a webhook you have checked yourself.
- `processEvent`: runs your function once per event id. The id is saved in the same database transaction as your changes. If your function throws, both are undone and the next delivery tries again.
- `withIdempotentSideEffect`: the same for one named step of an event.
- `PROCESSED_EVENT_SCHEMA_SQL`: the table both of them need.
- `fetchPaddleAccountId`: finds the account of a Paddle refund or chargeback.
- `processedEventKey`: the key under which `processEvent` stores an event.

## What it does not do

**Repeated webhooks**

- `processEvent` protects changes made in its own transaction. An email or API call inside your function can still happen twice if the transaction fails afterwards.
- Two changes of one LemonSqueezy subscription within the same second share an id, so the second one is skipped.
- It never deletes old ids.

**Money**

- Amounts are whole numbers in the smallest unit of the currency (`4900` is 49.00 US dollars). An amount it cannot read becomes `0`, without an error.
- Currency codes from Stripe and Paddle are passed on as sent, the other two in lower case. Ignore case when you compare. A missing currency becomes `usd`.
- Slow Stripe payments, such as bank transfers, are reported when they are paid. For that, also send `checkout.session.async_payment_succeeded` to your webhook. One that fails is not reported.
- `amountRefunded` is what was refunded so far. A LemonSqueezy order that is not paid is skipped, and no webhook tells you when it is paid later. A paid one becomes `purchase.completed`, also when it starts a subscription.
- `subscription.canceled` means that the subscription has ended. Canceling the next renewal is `subscription.updated`. For LemonSqueezy also send `subscription_expired`, for Polar `subscription.revoked`.
- `invoice.paid` from LemonSqueezy has an empty `priceId`, and every `billing_reason` other than `initial` counts as a renewal. Look the plan up by `subscriptionId`.
- Refunds per line and chargebacks are read for Paddle only.

**Setup**

- `accountId` is empty when the payment did not carry the account id that `createCheckout` adds. `withTenant` then throws. For Paddle refunds and chargebacks it is always empty: use `event.accountId || (await fetchPaddleAccountId(config, event.paymentId))`. The Paddle API key needs the `transaction.read` permission, and your webhook needs `adjustment.created`.
- An empty webhook secret throws `ConfigError` when you create the object.
- A checkout has one price, quantity 1. Stripe checkouts always turn on automatic tax. Only Stripe uses `mode` and `cancelUrl`. Paddle gets `successUrl` as the address of its checkout page. `createDiscount`, Paddle only, always makes a 10 percent code.
- It does not cancel subscriptions, send refunds, give access to what was bought or answer the webhook request.

## Where it runs

- `@caisson-sh/billing-orchestration`: Node and Bun. It does not work in a browser bundle. `processEvent` needs Postgres, a database role named `app` and the SQL above, which you apply. See [tenancy-rls](../tenancy-rls/README.md) for `withTenant`. Checkouts need a provider account.
- `@caisson-sh/billing-orchestration/browser`: also browsers. Only `assertValidSourceEventId`, `processedEventKey` and `sideEffectEventKey`, which check and build event ids.

## Status

Version 0.5.0, as on npm. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
