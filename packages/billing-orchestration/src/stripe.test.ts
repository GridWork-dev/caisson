// Stripe driver + mapper: Stripe→domain event mapping, the StripeEventSchema envelope boundary, and
// createCheckout metadata stamping. The raw-body signature-VERIFY assertions live with the open
// verifier in @caisson-sh/billing (packages/billing/src/webhook.test.ts); this file covers the
// parse/driver half.
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createStripeBilling,
  parseStripeEvent,
  StripeEventSchema,
} from "./index.ts";

const SECRET = "whsec_test_secret";
const T = 1_700_000_000;

function signed(body: string, secret = SECRET, t = T): string {
  const sig = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${sig}`;
}

const checkoutBody = JSON.stringify({
  id: "evt_123",
  type: "checkout.session.completed",
  data: {
    object: {
      amount_total: 89900,
      currency: "usd",
      payment_intent: "pi_123",
      metadata: { account_id: "acct_a", price_id: "price_pack_PLACEHOLDER" },
    },
  },
});

describe("event mapping", () => {
  test("checkout.session.completed → purchase.completed (one-time enrichment)", () => {
    const event = JSON.parse(checkoutBody) as Parameters<
      typeof parseStripeEvent
    >[0];
    expect(parseStripeEvent(event)).toEqual({
      type: "purchase.completed",
      sourceEventId: "evt_123",
      accountId: "acct_a",
      amountTotal: 89900,
      currency: "usd",
      lineItems: [
        {
          priceId: "price_pack_PLACEHOLDER",
          quantity: 1,
          itemId: "",
          chargedAmount: 89900,
        },
      ],
      paymentId: "pi_123",
    });
  });

  test("a slow payment is a purchase when it is paid, not when the checkout ends", () => {
    const session = (type: string, payment_status: string, mode = "payment") =>
      parseStripeEvent({
        id: `evt_${type}`,
        type,
        data: {
          object: {
            mode,
            amount_total: 4900,
            currency: "usd",
            payment_intent: "pi_slow",
            payment_status,
            metadata: { account_id: "acct_a", price_id: "price_1" },
          },
        },
      });
    const completed = "checkout.session.completed";
    expect(session(completed, "unpaid")).toBeNull();
    expect(
      session("checkout.session.async_payment_failed", "unpaid"),
    ).toBeNull();
    expect(
      session("checkout.session.async_payment_succeeded", "paid"),
    ).toMatchObject({
      type: "purchase.completed",
      accountId: "acct_a",
      paymentId: "pi_slow",
      amountTotal: 4900,
    });
    expect(session(completed, "paid")?.type).toBe("purchase.completed");
    // A free order (100 percent off) needs no payment and is a purchase at once.
    expect(session(completed, "no_payment_required")?.type).toBe(
      "purchase.completed",
    );
    // Saving a card and starting a subscription are no purchase, and neither is a status Stripe adds later.
    expect(session(completed, "no_payment_required", "setup")).toBeNull();
    expect(session(completed, "paid", "subscription")).toBeNull();
    expect(session(completed, "processing")).toBeNull();
  });

  test("invoice.paid reads the same facts from both invoice shapes of Stripe's API", () => {
    const metadata = { account_id: "acct_a" };
    const invoice = {
      id: "in_1",
      amount_paid: 129900,
      currency: "usd",
      billing_reason: "subscription_cycle",
    };
    const before = {
      ...invoice,
      subscription: "sub_1",
      subscription_details: { metadata },
      lines: { data: [{ price: { id: "price_1" } }] },
    };
    // From API version 2025-03-31 on.
    const since = {
      ...invoice,
      parent: {
        type: "subscription_details",
        subscription_details: { metadata, subscription: "sub_1" },
      },
      lines: {
        data: [
          {
            pricing: {
              type: "price_details",
              price_details: { price: "price_1", product: "prod_1" },
            },
          },
        ],
      },
    };
    const read = (object: Record<string, unknown>) =>
      parseStripeEvent({ id: "evt_1", type: "invoice.paid", data: { object } });
    expect(read(since)).toMatchObject({
      type: "invoice.paid",
      accountId: "acct_a",
      subscriptionId: "sub_1",
      priceId: "price_1",
    });
    expect(read(since)).toEqual(read(before));
  });

  test("invoice.paid names the plan, not the proration line that stands before it", () => {
    const priceOf = (data: unknown[]) => {
      const event = parseStripeEvent({
        id: "evt_1",
        type: "invoice.paid",
        data: { object: { id: "in_1", lines: { data } } },
      });
      return event?.type === "invoice.paid" ? event.priceId : null;
    };
    const before = (price: string, proration: boolean) => ({
      type: "subscription",
      proration,
      price: { id: price },
    });
    // From API version 2025-03-31 on.
    const since = (price: string, proration: boolean) => ({
      parent: {
        type: "subscription_item_details",
        subscription_item_details: { proration },
      },
      pricing: { price_details: { price } },
    });
    for (const line of [before, since]) {
      expect(
        priceOf([line("old", true), line("new", true), line("new", false)]),
      ).toBe("new");
      expect(priceOf([line("old", true)])).toBe("old");
    }
  });

  test("customer.subscription.deleted → subscription.canceled carries the subscription id", () => {
    const event = {
      id: "evt_del",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_gone", metadata: { account_id: "acct_a" } } },
    } as Parameters<typeof parseStripeEvent>[0];
    expect(parseStripeEvent(event)).toEqual({
      type: "subscription.canceled",
      sourceEventId: "evt_del",
      accountId: "acct_a",
      subscriptionId: "sub_gone",
    });
  });

  test("charge.refunded → refund.completed joins on the PaymentIntent id", () => {
    // The Charge carries the account on its own metadata (Stripe copies the PaymentIntent metadata
    // stamped at checkout onto the Charge) and `payment_intent` — the join key back to the purchase.
    const event = {
      id: "evt_ref",
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: "pi_123",
          amount_refunded: 89900,
          currency: "usd",
          refunded: true,
          metadata: { account_id: "acct_a" },
        },
      },
    } as Parameters<typeof parseStripeEvent>[0];
    expect(parseStripeEvent(event)).toEqual({
      type: "refund.completed",
      sourceEventId: "evt_ref",
      accountId: "acct_a",
      paymentId: "pi_123",
      amountRefunded: 89900,
      currency: "usd",
      fullyRefunded: true,
      adjustmentId: "",
      items: [],
    });
  });

  test("a PARTIAL charge.refunded maps with fullyRefunded=false (mapper no-ops downstream)", () => {
    // Stripe leaves `refunded` false on a partial refund; a downstream mapper must not revoke all
    // access or claw the whole grant.
    const event = {
      id: "evt_partial",
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: "pi_123",
          amount_refunded: 100,
          currency: "usd",
          refunded: false,
          metadata: { account_id: "acct_a" },
        },
      },
    } as Parameters<typeof parseStripeEvent>[0];
    const parsed = parseStripeEvent(event);
    expect(parsed?.type).toBe("refund.completed");
    expect(parsed && "fullyRefunded" in parsed && parsed.fullyRefunded).toBe(
      false,
    );
  });

  test("a subscription-mode checkout.session.completed maps to null (not a one-time purchase)", () => {
    // Subscription signups fire this event too, but carry no PaymentIntent — the first grant
    // arrives via invoice.paid. Mapping to purchase.completed would throw on the empty paymentId.
    const event = {
      id: "evt_cs_sub",
      type: "checkout.session.completed",
      data: {
        object: {
          mode: "subscription",
          payment_intent: null,
          metadata: { account_id: "acct_a" },
          client_reference_id: "acct_a",
        },
      },
    } as Parameters<typeof parseStripeEvent>[0];
    expect(parseStripeEvent(event)).toBeNull();
  });

  test("invoice.paid → enriched domain event", () => {
    const event = {
      id: "evt_inv",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_123",
          amount_paid: 9900,
          currency: "usd",
          subscription: "sub_123",
          billing_reason: "subscription_cycle",
          // The real cycle-invoice shape: account on subscription_details.metadata (readAccountId's
          // PRIMARY source), not top-level metadata (its fallback).
          subscription_details: { metadata: { account_id: "acct_a" } },
          lines: { data: [{ price: { id: "price_dev_PLACEHOLDER" } }] },
        },
      },
    } as Parameters<typeof parseStripeEvent>[0];
    expect(parseStripeEvent(event)).toEqual({
      type: "invoice.paid",
      sourceEventId: "evt_inv",
      accountId: "acct_a",
      amountTotal: 9900,
      currency: "usd",
      subscriptionId: "sub_123",
      priceId: "price_dev_PLACEHOLDER",
      billingReason: "subscription_cycle",
      invoiceId: "in_123",
    });
  });

  test("invoice.paid resolves the account from subscription_details.metadata (cycle invoice)", () => {
    // A real subscription cycle invoice carries the account on subscription_details.metadata (reflected
    // from subscription_data[metadata] at checkout) — NOT on top-level metadata / client_reference_id,
    // which Stripe never copies onto invoices. readAccountId must read it here or the grant never fires.
    const event = {
      id: "evt_sub",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_sub",
          amount_paid: 9900,
          currency: "usd",
          subscription: "sub_x",
          billing_reason: "subscription_cycle",
          subscription_details: { metadata: { account_id: "acct_sub" } },
          lines: { data: [{ price: { id: "price_dev_PLACEHOLDER" } }] },
        },
      },
    } as Parameters<typeof parseStripeEvent>[0];
    expect(parseStripeEvent(event)?.accountId).toBe("acct_sub");
  });

  test("an unhandled event type maps to null", () => {
    expect(
      parseStripeEvent({
        id: "evt_x",
        type: "payment_intent.created",
        data: { object: {} },
      }),
    ).toBeNull();
  });

  test("verifyAndParse ties verification + mapping behind the port", () => {
    const billing = createStripeBilling({
      webhookSecret: SECRET,
      apiKey: "sk_test",
    });
    const out = billing.verifyAndParse(checkoutBody, signed(checkoutBody), {
      now: T,
    });
    expect(out).toMatchObject({
      type: "purchase.completed",
      accountId: "acct_a",
    });
  });
});

describe("StripeEventSchema (envelope boundary validation)", () => {
  test("accepts a well-formed envelope", () => {
    const result = StripeEventSchema.safeParse({
      id: "evt_x",
      type: "checkout.session.completed",
      data: { object: {} },
    });
    expect(result.success).toBe(true);
  });

  test("accepts a REAL-shaped envelope — livemode/api_version/created are documented Stripe fields", () => {
    // Regression pin (as for the Paddle envelope): a real Stripe event
    // always carries these fields; the old `.strict()` schema rejected every real delivery.
    const result = StripeEventSchema.safeParse({
      id: "evt_x",
      object: "event",
      api_version: "2024-06-20",
      created: 1_750_000_000,
      livemode: true,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      type: "checkout.session.completed",
      data: { object: {} },
    });
    expect(result.success).toBe(true);
  });

  test("rejects an envelope missing id or with the wrong shape", () => {
    expect(
      StripeEventSchema.safeParse({
        type: "x",
        data: { object: {} },
      }).success,
    ).toBe(false);
    expect(
      StripeEventSchema.safeParse({
        id: 123,
        type: "x",
        data: { object: {} },
      }).success,
    ).toBe(false);
  });

  test("verifyAndParse accepts a signed REAL-shaped delivery (full documented envelope) and maps it", () => {
    // End-to-end regression pin (as for the Paddle envelope): a validly-signed
    // body shaped like a real Stripe event must parse and map — the old strict envelope threw here.
    const realShapedBody = JSON.stringify({
      id: "evt_real_shape",
      object: "event",
      api_version: "2024-06-20",
      created: 1_750_000_000,
      livemode: true,
      pending_webhooks: 1,
      request: { id: null, idempotency_key: null },
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 5000,
          currency: "usd",
          payment_intent: "pi_real_shape",
          metadata: {
            account_id: "acct_a",
            price_id: "price_credit_pack_PLACEHOLDER",
          },
        },
      },
    });
    const billing = createStripeBilling({
      webhookSecret: SECRET,
      apiKey: "sk_test",
    });
    const event = billing.verifyAndParse(
      realShapedBody,
      signed(realShapedBody),
      {
        now: T,
      },
    );
    expect(event?.type).toBe("purchase.completed");
    expect(event?.sourceEventId).toBe("evt_real_shape");
  });
});

describe("createCheckout — metadata stamping", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // Capture the form-encoded body createCheckout POSTs to Stripe, returning a stub session url.
  async function paramsFor(input: {
    mode: "payment" | "subscription";
    priceId: string;
    accountId: string;
  }): Promise<URLSearchParams> {
    let body = "";
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      body = init?.body ?? "";
      return new Response(JSON.stringify({ url: "https://checkout.test/s" }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const billing = createStripeBilling({
      webhookSecret: SECRET,
      apiKey: "sk_test",
    });
    await billing.createCheckout({
      ...input,
      successUrl: "https://app.test/ok",
      cancelUrl: "https://app.test/no",
    });
    return new URLSearchParams(body);
  }

  test("a one-time (payment) checkout stamps payment_intent_data metadata (the refund join key)", async () => {
    const p = await paramsFor({
      mode: "payment",
      priceId: "price_x",
      accountId: "acct_a",
    });
    // Load-bearing: Stripe copies PaymentIntent metadata onto the Charge, so charge.refunded can
    // resolve the tenant + the purchase. Dropping these silently breaks the refund clawback path.
    expect(p.get("payment_intent_data[metadata][account_id]")).toBe("acct_a");
    expect(p.get("payment_intent_data[metadata][price_id]")).toBe("price_x");
    expect(p.get("metadata[price_id]")).toBe("price_x");
    expect(p.get("metadata[account_id]")).toBe("acct_a");
  });

  test("a subscription checkout stamps subscription_data metadata (cycle-invoice tenant resolution)", async () => {
    const p = await paramsFor({
      mode: "subscription",
      priceId: "price_sub",
      accountId: "acct_b",
    });
    expect(p.get("subscription_data[metadata][account_id]")).toBe("acct_b");
    // A subscription checkout must NOT stamp the one-time payment_intent_data fields.
    expect(p.get("payment_intent_data[metadata][account_id]")).toBeNull();
  });
});
