// The rule: each thing that happens at the payment provider takes effect exactly once. A delivery sent
// again changes nothing, and two different things never share an id.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import type { DomainBillingEvent } from "@caisson-sh/billing";
import { type TestPg, newTestPg } from "@caisson-sh/testing";
import {
  PROCESSED_EVENT_SCHEMA_SQL,
  createPolarBilling,
  parseLemonSqueezyEvent,
  parsePolarEvent,
  processEvent,
  withIdempotentSideEffect,
} from "./index.ts";

// The PGlite RLS harness flakes on the 5s default under runner load (the license-suite gotcha).
setDefaultTimeout(60_000);

let tp: TestPg;
beforeAll(async () => {
  tp = await newTestPg();
  await tp.exec(PROCESSED_EVENT_SCHEMA_SQL);
});
afterAll(async () => {
  await tp.close();
});

const at = (minute: number): string =>
  new Date(Date.UTC(2026, 4, 1, 9, minute)).toISOString();

type Delivery = (deliveryNo: number) => DomainBillingEvent | null;

/** One LemonSqueezy event. Each delivery of it has another `meta.webhook_id`, as real ones do. */
function lemonSqueezy(
  account: string,
  event_name: string,
  type: string,
  id: string,
  updated_at: string,
  attributes: Record<string, unknown> = {},
): Delivery {
  return (deliveryNo) =>
    parseLemonSqueezyEvent({
      meta: {
        event_name,
        custom_data: { account_id: account },
        webhook_id: `delivery_${deliveryNo}`,
      },
      data: { type, id, attributes: { ...attributes, updated_at } },
    });
}

function polar(
  account: string,
  type: string,
  id: string,
  timestamp: string,
  data: Record<string, unknown> = {},
): Delivery {
  return () =>
    parsePolarEvent({
      type,
      timestamp,
      data: { ...data, id, metadata: { account_id: account } },
    });
}

/** Deliver once; true when this delivery took effect. */
async function deliver(delivery: Delivery, no: number): Promise<boolean> {
  const event = delivery(no);
  if (event === null) throw new Error("the parser dropped the event");
  return tp.asTenant(event.accountId, async (tx) => {
    const outer = await processEvent(tx, event.sourceEventId, async () => {});
    const effect = await withIdempotentSideEffect(
      tx,
      event.sourceEventId,
      "email",
      async () => {},
    );
    expect(effect).toBe(!outer.alreadyProcessed);
    return effect;
  });
}

describe("one order or subscription, several events", () => {
  test("LemonSqueezy: a purchase, its two part refunds and a repeat of each", async () => {
    const order = (name: string, refunded_amount: number, minute: number) =>
      lemonSqueezy("acct_ls", name, "orders", "42", at(minute), {
        refunded_amount,
      });
    const events = [
      order("order_created", 0, 0),
      order("order_refunded", 100, 10),
      order("order_refunded", 250, 20),
    ];
    for (const event of events) {
      expect(await deliver(event, 1)).toBe(true);
      expect(await deliver(event, 2)).toBe(false);
    }
    // The order was touched in between, the refund is still the same one.
    expect(await deliver(order("order_refunded", 250, 30), 3)).toBe(false);
  });

  test("LemonSqueezy: a subscription that starts, changes twice and is canceled", async () => {
    const sub = (name: string, minute: number) =>
      lemonSqueezy("acct_ls", name, "subscriptions", "7", at(minute));
    const events = [
      sub("subscription_created", 0),
      sub("subscription_updated", 10),
      sub("subscription_updated", 20),
      // LemonSqueezy sends `updated` next to `cancelled`, both with the same time.
      sub("subscription_updated", 30),
      sub("subscription_cancelled", 30),
      sub("subscription_updated", 40),
      sub("subscription_expired", 40),
    ];
    for (const event of events) {
      expect(await deliver(event, 1)).toBe(true);
      expect(await deliver(event, 2)).toBe(false);
    }
  });

  test("Polar: a purchase, two part refunds, and a subscription canceled twice", async () => {
    const paid = { billing_reason: "purchase", total_amount: 5000 };
    const events = [
      polar("acct_polar", "order.paid", "ord_1", at(0), paid),
      polar("acct_polar", "order.refunded", "ord_1", at(10)),
      polar("acct_polar", "order.refunded", "ord_1", at(20)),
      polar("acct_polar", "subscription.created", "sub_1", at(0)),
      polar("acct_polar", "subscription.updated", "sub_1", at(10)),
      polar("acct_polar", "subscription.canceled", "sub_1", at(10)),
      polar("acct_polar", "subscription.updated", "sub_1", at(20)),
      polar("acct_polar", "subscription.canceled", "sub_1", at(20)),
      polar("acct_polar", "subscription.revoked", "sub_1", at(20)),
    ];
    for (const event of events) {
      expect(await deliver(event, 1)).toBe(true);
      expect(await deliver(event, 2)).toBe(false);
    }
  });
});

test("the ids credits are granted under have not changed", () => {
  // Rows with these ids exist in credit ledgers. Another spelling would grant the same purchase again.
  const ids = [
    lemonSqueezy("a", "order_created", "orders", "42", at(0)),
    lemonSqueezy("a", "subscription_created", "subscriptions", "7", at(0)),
    lemonSqueezy(
      "a",
      "subscription_payment_success",
      "subscription-invoices",
      "9",
      at(0),
    ),
    polar("a", "order.paid", "ord_1", at(0), { billing_reason: "purchase" }),
    polar("a", "subscription.created", "sub_1", at(0)),
  ].map((event) => event(1)?.sourceEventId);
  expect(ids).toEqual([
    "orders:42",
    "subscriptions:7",
    "subscription-invoices:9",
    "order.paid:ord_1",
    "subscription.created:sub_1",
  ]);
});

test("an id somebody already stored escaped keeps matching", async () => {
  // Before `:` was accepted, an app had to escape the id itself to use processEvent.
  const claim = (id: string) =>
    tp.asTenant("acct_escaped", (tx) => processEvent(tx, id, async () => {}));
  expect(await claim(encodeURIComponent("orders:900"))).toEqual({
    alreadyProcessed: false,
  });
  expect(await claim("orders:900")).toEqual({ alreadyProcessed: true });
});

test("a Polar delivery with the documented envelope is accepted", () => {
  const key = Buffer.from("polar-test-secret-bytes!");
  const body = JSON.stringify({
    type: "order.paid",
    timestamp: at(0),
    data: {
      id: "ord_1",
      billing_reason: "purchase",
      total_amount: 5000,
      metadata: { account_id: "a" },
    },
  });
  const now = 1_700_000_000;
  const signature = createHmac("sha256", key)
    .update(`msg_1.${now}.${body}`)
    .digest("base64");
  const event = createPolarBilling({
    accessToken: "polar_test",
    webhookSecret: `whsec_${key.toString("base64")}`,
  }).verifyAndParse(body, `msg_1.${now}.v1,${signature}`, { now });
  expect(event).toMatchObject({
    type: "purchase.completed",
    paymentId: "ord_1",
  });
});

// ── Random deliveries against a plain model ──

/** Deterministic random numbers (mulberry32), so a failing sequence can be run again. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

test("random deliveries, repeats and late retries: every event takes effect once", async () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const next = seeded(seed);
    const account = `acct_seed_${seed}`;
    /** What happened at the provider, and which of it the app has acted on. The whole model. */
    const happened: { delivery: Delivery; handled: boolean }[] = [];
    let clock = 0;
    for (let step = 0; step < 80; step += 1) {
      if (happened.length === 0 || next(2) === 0) {
        clock += 1;
        // Few ids, so one resource collects many events. A first event happens once per resource.
        const id = `seed${seed}_${next(3)}`;
        const [name, type, first] = (
          [
            ["order_created", "orders", true],
            ["order_refunded", "orders", false],
            ["subscription_created", "subscriptions", true],
            ["subscription_updated", "subscriptions", false],
            ["subscription_cancelled", "subscriptions", false],
            ["order.paid", "", true],
            ["order.refunded", "", false],
            ["subscription.created", "", true],
            ["subscription.updated", "", false],
            ["subscription.canceled", "", false],
          ] as const
        )[next(10)]!;
        const event =
          type === ""
            ? polar(account, name, id, at(clock), {
                billing_reason: "purchase",
              })
            : lemonSqueezy(account, name, type, id, at(clock), {
                refunded_amount: clock,
              });
        const before = `${name} ${id}`;
        if (first && firsts.has(before)) continue;
        if (first) firsts.add(before);
        happened.push({ delivery: event, handled: false });
      }
      const entry = happened[next(happened.length)]!;
      expect(await deliver(entry.delivery, step)).toBe(!entry.handled);
      entry.handled = true;
    }
  }
});

/** First events already sent. The ids hold the seed, so sequences never share one. */
const firsts = new Set<string>();
