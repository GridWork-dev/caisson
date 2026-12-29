# Changelog of @caisson-sh/billing-orchestration

## 0.5.0

Security and payment fixes. **BREAKING**: every point that says more than "nothing" under "What to do" needs a change in your app or in your webhook settings.

**Before you update, send these webhooks to your endpoint as well.** Without them the event on the right is never reported.

| Provider     | Webhook                                    | Needed for                                             |
| ------------ | ------------------------------------------ | ------------------------------------------------------ |
| Stripe       | `checkout.session.async_payment_succeeded` | `purchase.completed` of a slow payment                 |
| Paddle       | `adjustment.created`                       | `refund.completed` of an automatically approved refund |
| LemonSqueezy | `subscription_expired`                     | `subscription.canceled`                                |
| Polar        | `subscription.revoked`                     | `subscription.canceled`                                |

Fix Stripe checkouts being reported as `purchase.completed` without a payment. An unpaid checkout (bank
transfer or another slow method) now reports nothing. `purchase.completed` comes when Stripe says the money
has arrived; if the payment fails, nothing comes. A session in `setup` mode, which only saves a card, is no
longer a purchase either. Affected: apps whose Stripe checkout offers such methods or saves cards.

What to do: also send `checkout.session.async_payment_succeeded` to your Stripe webhook, otherwise slow
payments are never reported. Give access and credits once per `paymentId`: a checkout that was still unpaid
when you updated is reported a second time when it is paid.

Fix Stripe subscription payments arriving without account, subscription and price. Affected: webhooks that
use Stripe API version 2025-03-31 or newer, where Stripe moved these fields. Both shapes are read now.

What to do: nothing. Payments that were not credited because of this can be sent again from Stripe.

Fix `priceId` of a Stripe `invoice.paid` naming the old plan when the invoice also holds the difference
from a plan change. Affected: Stripe subscriptions whose plan can change in the middle of a period.

What to do: nothing.

Fix Paddle refunds that Paddle approves automatically never being reported: they arrive only as
`adjustment.created`, which was ignored. Affected: every live Paddle account. The sandbox does not show it.

What to do: send `adjustment.created` to your Paddle webhook, next to `adjustment.updated`. Take credits
back once per `paymentId` or `adjustmentId`, as before.

Fix Paddle refunds and chargebacks that cannot be matched to a customer. Paddle leaves your account id out
of these webhooks, so `accountId` was empty on every real one. Affected: every app that takes refunds
through Paddle. The new `fetchPaddleAccountId` reads the account from the transaction.

What to do: for these two events, read the account like this. Your Paddle API key needs the
`transaction.read` permission.

```ts
import { fetchPaddleAccountId } from "@caisson-sh/billing-orchestration";

const config = { apiKey, env: "production" } as const; // or "sandbox"
const accountId =
  event.accountId || (await fetchPaddleAccountId(config, event.paymentId));
```

It throws `InternalError` when Paddle does not answer: let the webhook fail, and Paddle sends it again. It
throws `ValidationError` when the payment names no account, for example one that was not made with
`createCheckout`. Catch that one, settle the payment by hand and answer with 200, or Paddle sends the webhook
again and again.

Fix `priceId` of a Paddle subscription payment naming a one-time item, such as a setup fee, when that item
stands first. `invoice.paid` now names the plan, and `onWarn` is called when the payment held more items.

What to do: nothing for a plan alone. If you sell one-time items together with a plan, set `onWarn` and read
the other items from Paddle's API.

Fix LemonSqueezy and Polar webhooks: `processEvent` and `withIdempotentSideEffect` threw on every one of
their ids, the Polar driver refused the `timestamp` field Polar sends, a LemonSqueezy refund shared its
id with the purchase (and a subscription's update or cancellation with its creation), and a LemonSqueezy
plan-change invoice was reported as a new billing cycle. Stripe and Paddle are not affected.
`assertValidSourceEventId` and `sideEffectEventKey` accept these ids too, and the new `processedEventKey`
returns the key an event is stored under.

What to do: nothing for purchases, invoices and new subscriptions, their ids are the same as before. The
ids of refunds, subscription updates and cancellations from these two providers are new. If you stored
the old ones, a webhook of that kind you handled before the update and that is sent again counts as new
once. If you replaced the `:` yourself before you called `processEvent`, keep doing it the same way, or
events you have handled count as new (`encodeURIComponent` is the exception, those keys still match). If
you grant credits for `subscription_cycle`, LemonSqueezy plan changes (`updated`) no longer do.

Fix the Polar and LemonSqueezy objects refusing a correctly signed webhook when it has a top-level field
they do not know. Every new field at the provider would have stopped all payments. Such fields are now
ignored, as for Stripe and Paddle.

What to do: nothing.

Fix a LemonSqueezy order that is still `pending`, or `failed` or `fraudulent`, being reported as
`purchase.completed`. Only a paid order is one now. Affected: every app that sells through LemonSqueezy.

What to do: nothing for paid orders. LemonSqueezy documents no webhook for a pending order that is paid
later. If you accept such payments, read the order from their API.

Fix `amountRefunded` of a partial LemonSqueezy refund being the whole order total. Affected: apps that
read that amount for LemonSqueezy.

What to do: nothing. The amount is what has been refunded on the order so far, as with Stripe.

Fix when a LemonSqueezy subscription is reported as `subscription.canceled`. It was sent as soon as the
customer canceled the renewal, although the paid time was still running, and never when a subscription
ended after failed payments. It is now sent when the subscription ends.

What to do: also send `subscription_expired` to your webhook. Canceling the renewal is reported as
`subscription.updated`.

Fix when a Polar subscription is reported as `subscription.canceled`. It was sent as soon as the customer
canceled the renewal, although the paid time was still running, and never when a subscription ended after
failed payments. It is now sent when the subscription ends.

What to do: also send `subscription.revoked` to your webhook. Canceling the renewal is reported as
`subscription.updated`.

Fix `createStripeBilling` and `createPaddleBilling` accepting an empty webhook secret, and
`createPolarBilling` one that is only `whsec_`: with a missing setting, anyone could sign a webhook that
passed.

What to do: set the secret. Without one, all four `create*Billing` functions now throw `ConfigError` at
startup. Working setups need no change.

Earlier versions: see the changelog inside the package on npm.
