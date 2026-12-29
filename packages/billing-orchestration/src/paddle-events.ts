// The Paddle->domain event mapper. Maps a verified Paddle Billing webhook payload to the SAME
// provider-agnostic DomainBillingEvent union the Stripe driver produces (./events.ts) — no Paddle
// type escapes the package; a host consumes only DomainBillingEvent either way.
//
// Paddle's `transaction.completed` is the ONE event Paddle fires for BOTH a one-time purchase AND
// every subscription charge (the initial automatic charge AND each renewal) — there is no
// Stripe-style split across checkout.session.completed / invoice.paid (this one event drives both
// the one-time grant and the annual cycle->grant"). A transaction carrying a `subscription_id` is
// therefore NEVER a one-time purchase.completed — mirroring the Stripe driver's
// checkout.session.completed subscription-mode guard — it routes instead through the cycle/
// invoice-equivalent path (mapped onto the existing `invoice.paid` union member, which is what the
// host's cycle->grant mapper already reads regardless of provider).
//
// The tenant resolves from `custom_data.account_id`, stamped at checkout and propagated NATIVELY by
// Paddle onto the transaction + subscription — this removes the Stripe driver's
// subscription_data[metadata]-stamping workaround.
//
// The envelope is Zod-validated at the boundary (services-hardening MED finding): the raw webhook
// body used to be trusted via a bare `JSON.parse(rawBody) as PaddleEvent` cast — a type-level
// assertion with no runtime check, so a malformed delivery would flow straight into the mapper
// below. `PaddleEventSchema` rejects an envelope that is missing `event_id`/`event_type`/`data` or
// carries them with the wrong type; `provider.ts`'s `verifyAndParse` parses through it
// (`parseStrict`, throwing a `ValidationError`) BEFORE this file's mapper ever sees the event.
//
// Deliberately NOT `.strict()` (seen on live deliveries): every real Paddle delivery
// carries the full documented envelope — `event_id`, `event_type`, `occurred_at`,
// `notification_id`, `data` — and Paddle documents adding fields as a non-breaking change with no
// API version bump. A strict envelope rejected every REAL webhook with a 400 (the integration
// fixtures were minimal three-field envelopes, so tests stayed green), which on the money path
// means paid purchases never fulfill. Authenticity is the signature's job (verifyPaddleWebhook
// runs first); this schema guarantees only the shape of the fields we consume. Unknown envelope
// keys are stripped by the default `z.object` parse. `data` itself stays a loose
// `Record<string, unknown>` — the `read*` helpers below are ALREADY the
// defensive/fail-closed-to-safe-default layer for it.
import { z } from "zod";
import { readString } from "./event-readers.ts";
import { ValidationError } from "@caisson-sh/kernel";
import type { DomainBillingEvent } from "@caisson-sh/billing";

export const PaddleEventSchema = z.object({
  event_id: z.string(),
  event_type: z.string(),
  data: z.record(z.string(), z.unknown()),
});

export type PaddleEvent = z.infer<typeof PaddleEventSchema>;

/** Paddle money fields are decimal STRINGS of the smallest currency unit (e.g. "4900" = $49.00). */
function readMoneyMinorUnits(value: unknown): number {
  if (typeof value !== "string" || value.trim() === "") return 0;
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) ? n : 0;
}

/** Read `custom_data.account_id` — Paddle's native checkout->transaction/subscription propagation.
 * Adjustments (refunds, chargebacks) have no `custom_data`, so their event has an empty `accountId`:
 * see `fetchPaddleAccountId`. */
export function readAccountId(obj: Record<string, unknown>): string {
  const customData = obj.custom_data;
  if (typeof customData !== "object" || customData === null) return "";
  return readString((customData as Record<string, unknown>).account_id);
}

/** The plan's price id of a subscription transaction (the invoice.paid path). The first charge can also
 * hold one-time items such as a setup fee, in any order: the plan is the item whose price has a
 * `billing_cycle`. The event has room for one price, so further items go to `onWarn`. */
function readPlanPriceId(
  obj: Record<string, unknown>,
  onWarn?: (message: string) => void,
): string {
  const items: unknown[] = Array.isArray(obj.items) ? obj.items : [];
  const prices = items.map((item) => {
    const price =
      typeof item === "object" && item !== null
        ? (item as Record<string, unknown>).price
        : null;
    return typeof price === "object" && price !== null
      ? (price as Record<string, unknown>)
      : {};
  });
  const plan = prices.find((price) => price.billing_cycle != null) ?? prices[0];
  if (prices.length > 1) {
    onWarn?.(
      `Paddle subscription transaction has ${prices.length} items, invoice.paid reports only the plan`,
    );
  }
  return readString(plan?.id);
}

/** Read a positive integer `quantity` from a Paddle line item, defaulting to 1 when absent/invalid. */
function readQuantity(item: Record<string, unknown>): number {
  const q = item.quantity;
  return typeof q === "number" && Number.isInteger(q) && q > 0 ? q : 1;
}

/** The transaction's `details.line_items[]` — the array carrying each line's `txnitm_…` id, its own
 * `price_id`, and its per-line `totals` (the request-echo `items[]` carries neither). Grouped into
 * FIFO queues keyed by `price_id`: Paddle does not guarantee `items[]` and
 * `details.line_items[]` share an index order, only that each line item echoes the `price_id` it was
 * priced from — correlating by that key (rather than by array position) is correct regardless of
 * ordering. Two lines sharing a `price_id` (the same SKU bought twice) still correlate correctly: each
 * is queued in the order it appears in `details.line_items[]` and consumed in that same order by
 * `readLineItems`, so if the two arrays are BOTH in Paddle's natural order the pairing is identical to
 * the old positional read — this only fixes the case where they diverge. Read best-effort — a
 * missing/malformed `details`/`line_items` yields an empty map, never a throw HERE. */
function readLineItemQueues(
  obj: Record<string, unknown>,
): Map<string, { itemId: string; chargedAmount: number }[]> {
  const queues = new Map<string, { itemId: string; chargedAmount: number }[]>();
  const details = obj.details;
  if (typeof details !== "object" || details === null) return queues;
  const lines = (details as Record<string, unknown>).line_items;
  if (!Array.isArray(lines)) return queues;
  for (const raw of lines) {
    if (typeof raw !== "object" || raw === null) continue;
    const rec = raw as Record<string, unknown>;
    const priceId = readString(rec.price_id);
    const totals = rec.totals;
    const chargedAmount =
      typeof totals === "object" && totals !== null
        ? readMoneyMinorUnits((totals as Record<string, unknown>).total)
        : 0;
    const queue = queues.get(priceId) ?? [];
    queue.push({ itemId: readString(rec.id), chargedAmount });
    queues.set(priceId, queue);
  }
  return queues;
}

/** EVERY line of a one-time transaction: `items[].price.id` + `items[].quantity` — a multi-item cart
 * is ONE transaction carrying N lines; fulfilling only `items[0]` under-grants a cart the customer paid
 * for in full — enriched per line with its `details.line_items[].id` (`txnitm_…`) join key + charged
 * total for per-line refunds. FAILS CLOSED on any unreadable line in a non-empty `items` (money path):
 * throwing makes `verifyAndParse` return a non-2xx so Paddle RETRIES, versus silently skipping the
 * line — which would ack the delivery and under-grant a customer who paid for it, permanently. An
 * absent / empty `items` returns [] (the caller maps that to null: nothing to grant — a genuinely
 * itemless event, NOT a dropped paid line). */
function readLineItems(obj: Record<string, unknown>): {
  priceId: string;
  quantity: number;
  itemId: string;
  chargedAmount: number;
}[] {
  const items = obj.items;
  if (!Array.isArray(items)) return [];
  const queues = readLineItemQueues(obj);
  const lines = items.map((raw) => {
    if (typeof raw !== "object" || raw === null) {
      throw new ValidationError("Paddle line item is not an object");
    }
    const item = raw as Record<string, unknown>;
    const price = item.price;
    if (typeof price !== "object" || price === null) {
      throw new ValidationError("Paddle line item is missing its price object");
    }
    const priceId = readString((price as Record<string, unknown>).id);
    if (priceId === "") {
      throw new ValidationError("Paddle line item is missing its price id");
    }
    // Dequeue this price id's next FIFO-ordered details.line_items entry (keyed join); an
    // exhausted/absent queue for this price id falls back to the empty sentinels, same as before.
    const detail = queues.get(priceId)?.shift() ?? {
      itemId: "",
      chargedAmount: 0,
    };
    return {
      priceId,
      quantity: readQuantity(item),
      itemId: detail.itemId,
      chargedAmount: detail.chargedAmount,
    };
  });
  // Fail closed on a MULTI-line transaction whose per-line join id is missing (details.line_items
  // absent/short/idless → the "" sentinel). Two credit-bearing lines with itemId "" collide on the
  // credit ledger's (source_event_id, event_type, COALESCE(line_item_id,'')) uniqueness key, so every
  // credit-bearing line past the first hits ON CONFLICT DO NOTHING and is SILENTLY dropped while the
  // webhook acks 200 — the customer pays for the whole cart and receives only the first line's credits.
  // Throwing returns a non-2xx so Paddle redelivers (same fail-closed money-path contract as the
  // missing-price-id throw above). A single-line transaction with the "" sentinel cannot collide, so
  // it stays allowed — the common no-details.line_items case for a one-SKU buy.
  if (lines.length > 1 && lines.some((line) => line.itemId === "")) {
    throw new ValidationError(
      "Paddle multi-line transaction is missing a per-line join id (details.line_items)",
    );
  }
  // Fail closed on a duplicate NON-empty per-line join id — the same collision as the ""
  // sentinel case above, just with a real txnitm_ id repeated across 2+ lines (a malformed/duplicated
  // details.line_items delivery). Two lines sharing one itemId collide on the same credit-ledger
  // uniqueness key, so the second silently no-ops while the webhook still acks 200.
  const nonEmptyIds = lines
    .map((line) => line.itemId)
    .filter((itemId) => itemId !== "");
  if (new Set(nonEmptyIds).size !== nonEmptyIds.length) {
    throw new ValidationError(
      "Paddle multi-line transaction has duplicate per-line join ids (details.line_items)",
    );
  }
  return lines;
}

/** Parse a PARTIAL adjustment's `data.items[]` into per-line refund entries. Skips Paddle-generated
 * `tax`/`proration` items (not operator-initiated line refunds, so no `onWarn` — this is expected
 * shape, not an anomaly); each `full`/`partial` item maps to `{itemId: item.item_id (txnitm_),
 * amountRefunded: totals.total, fullyRefunded: type==='full'}`. A MALFORMED item (not an object, or
 * missing its `item_id`) is still skipped (best-effort enrichment — the whole-adjustment
 * `amountRefunded` still records the money movement) but now signals through the optional `onWarn`
 * so a malformed delivery is observable instead of a silent drop; `console.log` is banned in
 * product code, so the caller wires this to its own telemetry/log surface. An absent `items` yields
 * []. THROWS on a repeated `item_id` across the surviving entries — see the comment at the check. */
function readAdjustmentItems(
  obj: Record<string, unknown>,
  onWarn?: (message: string) => void,
): {
  itemId: string;
  amountRefunded: number;
  fullyRefunded: boolean;
}[] {
  const items = obj.items;
  if (!Array.isArray(items)) return [];
  const out: {
    itemId: string;
    amountRefunded: number;
    fullyRefunded: boolean;
  }[] = [];
  for (const raw of items) {
    if (typeof raw !== "object" || raw === null) {
      onWarn?.("Paddle adjustment item is not an object — skipped");
      continue;
    }
    const item = raw as Record<string, unknown>;
    const type = readString(item.type);
    if (type !== "full" && type !== "partial") continue; // skip tax/proration
    const itemId = readString(item.item_id);
    if (itemId === "") {
      onWarn?.("Paddle adjustment item is missing its item_id — skipped");
      continue;
    }
    const totals = item.totals;
    const amountRefunded =
      typeof totals === "object" && totals !== null
        ? readMoneyMinorUnits((totals as Record<string, unknown>).total)
        : 0;
    out.push({ itemId, amountRefunded, fullyRefunded: type === "full" });
  }
  // Fail closed on a repeated `item_id` within ONE adjustment — the same contract `readLineItems`
  // above already holds for `details.line_items`, which this path was simply missing. Without this
  // check: each entry is applied against the grant row for its line, and the applier's idempotency
  // anchor is the adjustment id recorded on that row, so the FIRST entry writes the adjustment id
  // and every later entry sharing the itemId is then refused as a redelivery — correctly, by a
  // guard that cannot tell this case from a real one. The refund under-records, the customer keeps a
  // credit floor higher than they paid for, and the webhook still acks 200. A non-2xx makes Paddle
  // redeliver the whole adjustment instead, so a malformed delivery is visible rather than
  // half-applied. Summing them would be guessing at intent on a shape Paddle does not legitimately
  // produce.
  const ids = out.map((entry) => entry.itemId);
  if (new Set(ids).size !== ids.length) {
    throw new ValidationError(
      "Paddle adjustment has duplicate per-line join ids (data.items)",
    );
  }
  return out;
}

/** `details.totals.grand_total` — the transaction's charged total, minor units. */
function readGrandTotal(obj: Record<string, unknown>): number {
  const details = obj.details;
  if (typeof details !== "object" || details === null) return 0;
  const totals = (details as Record<string, unknown>).totals;
  if (typeof totals !== "object" || totals === null) return 0;
  return readMoneyMinorUnits((totals as Record<string, unknown>).grand_total);
}

/** An adjustment's `totals.total` — the refunded amount, minor units. */
function readAdjustmentTotal(obj: Record<string, unknown>): number {
  const totals = obj.totals;
  if (typeof totals !== "object" || totals === null) return 0;
  return readMoneyMinorUnits((totals as Record<string, unknown>).total);
}

/** The refund an adjustment stands for, or null. Act ONLY on an approved refund — a pending or
 * rejected adjustment is a no-op (mirrors the Stripe driver's full-vs-partial refund discipline). */
function readApprovedRefund(
  event: PaddleEvent,
  accountId: string,
  onWarn?: (message: string) => void,
): DomainBillingEvent | null {
  const obj = event.data;
  if (readString(obj.action) !== "refund") return null;
  if (readString(obj.status) !== "approved") return null;
  const fullyRefunded = readString(obj.type) === "full";
  return {
    type: "refund.completed",
    sourceEventId: event.event_id,
    accountId,
    // The original transaction id — the same id the purchase grant keyed `sourceEventId` on
    // (the join key, Paddle's equivalent of Stripe's PaymentIntent id).
    paymentId: readString(obj.transaction_id),
    amountRefunded: readAdjustmentTotal(obj),
    currency: readString(obj.currency_code, "usd"),
    // `type: "full"` adjusts the transaction's grand total → whole-transaction revoke + claw.
    // `type: "partial"` carries `data.items[]` → per-line effect.
    fullyRefunded,
    // The adjustment's own id (`adj_…`) — the per-line clawback idempotency anchor (stable across
    // a redelivery of this adjustment, distinct per adjustment so sequential partials both claw).
    adjustmentId: readString(obj.id),
    // Only a partial adjustment carries per-line items; a full one revokes/claws by transaction id.
    items: fullyRefunded ? [] : readAdjustmentItems(obj, onWarn),
  };
}

/** Map a verified Paddle event to a DomainBillingEvent, or null for events we don't act on. `onWarn`
 * is an optional non-fatal-anomaly signal — fired when a partial adjustment's `items[]` carries a
 * malformed/idless entry (readAdjustmentItems) and when a subscription transaction has more items than
 * its plan (readPlanPriceId); never `console.log`. */
export function parsePaddleEvent(
  event: PaddleEvent,
  onWarn?: (message: string) => void,
): DomainBillingEvent | null {
  const obj = event.data;
  const accountId = readAccountId(obj);
  switch (event.event_type) {
    case "transaction.completed": {
      const subscriptionId = readString(obj.subscription_id);
      const txnId = readString(obj.id);
      // Affiliate attribution: the redeemed Paddle discount id (`dsc_…`), a sibling of
      // `data.id`/`data.subscription_id` on the transaction. Captured on BOTH the one-time
      // (purchase.completed) AND subscription (invoice.paid) mappings below — the join key the
      // affiliate commission report resolves. An undiscounted transaction has no `discount_id` (the
      // "" sentinel) → null; the event still parses (a purchase without a discount is the norm).
      const discountId = readString(obj.discount_id) || null;
      if (subscriptionId === "") {
        // One-time (non-subscription) purchase — the transaction id IS the one-off payment id: the
        // same id a later refund's adjustment.transaction_id joins back on. A degenerate event
        // missing it has nothing to anchor a grant's idempotency key on — never a guessed grant.
        if (txnId === "") return null;
        // Fulfill EVERY paid line, not just items[0]. A degenerate transaction with no readable line
        // item has nothing to grant — null rather than a guessed/empty grant.
        const lineItems = readLineItems(obj);
        if (lineItems.length === 0) return null;
        return {
          type: "purchase.completed",
          sourceEventId: event.event_id,
          accountId,
          amountTotal: readGrandTotal(obj),
          currency: readString(obj.currency_code, "usd"),
          lineItems,
          paymentId: txnId,
          discountId,
        };
      }
      // Subscription-linked transaction (the subscription's first automatic charge OR a renewal —
      // Paddle fires this SAME event for both; there is no separate per-cycle webhook). This must
      // NEVER map to purchase.completed (mirrors the Stripe driver's checkout.session.completed
      // subscription-mode guard) — the grant instead routes through the cycle/invoice-equivalent
      // path below. A degenerate event with no transaction id to anchor the grant's idempotency key
      // on returns null rather than risk a malformed grant.
      if (txnId === "") return null;
      return {
        type: "invoice.paid",
        sourceEventId: event.event_id,
        accountId,
        amountTotal: readGrandTotal(obj),
        currency: readString(obj.currency_code, "usd"),
        subscriptionId,
        priceId: readPlanPriceId(obj, onWarn),
        // Paddle's `origin` says HOW the charge arose (verified against developer.paddle.com's
        // transaction.completed reference + the subscription-created/renewed simulator scenarios,
        // 2026-07-01), mapped onto the billingReason vocabulary the cycle->grant gate
        // (a host's GRANTING_REASONS set) recognizes:
        //   web | api                → the subscription's FIRST charge (Paddle.js checkout / an
        //                              API-created transaction, e.g. provider.ts createCheckout)
        //                              → "subscription_create" (grants)
        //   subscription_recurring   → a renewal cycle → "subscription_cycle" (grants)
        //   subscription_charge      → a MID-CYCLE one-time charge FOR the subscription
        //                              (addon/topup) — NOT the first charge; granting the plan's
        //                              cycle allotment here would OVER-grant, so it passes through
        //                              as its own non-granting reason
        //   subscription_update / subscription_payment_method_change → proration / $0
        //                              method-change transactions — non-granting
        // An absent origin passes through as "" — not in GRANTING_REASONS, so it grants nothing
        // (fail-closed; Paddle documents `origin` as always present on a transaction).
        billingReason: ((): string => {
          const origin = readString(obj.origin);
          if (origin === "subscription_recurring") return "subscription_cycle";
          if (origin === "web" || origin === "api")
            return "subscription_create";
          return origin;
        })(),
        // The idempotency anchor is the transaction id: unique per charge (each renewal is its own
        // transaction) and stable across event redeliveries. `invoice_id` — the earlier anchor —
        // IS populated on automatically-collected transactions at completion, but Paddle documents
        // it DEPRECATED (Invoice API compat, scheduled for removal in the next API version);
        // anchoring idempotency on a field the provider plans to drop would silently re-key
        // mid-life (corrected + verified 2026-07-01).
        invoiceId: txnId,
        discountId,
      };
    }
    case "subscription.created":
      return {
        type: "subscription.created",
        sourceEventId: event.event_id,
        accountId,
      };
    case "subscription.updated":
      return {
        type: "subscription.updated",
        sourceEventId: event.event_id,
        accountId,
      };
    case "subscription.canceled":
      return {
        type: "subscription.canceled",
        sourceEventId: event.event_id,
        accountId,
        // The canceled object IS the subscription, so its own `id` is the subscription id.
        subscriptionId: readString(obj.id),
      };
    case "adjustment.created": {
      // A chargeback/dispute — fired ONLY on `action: 'chargeback'` (Paddle's bank-initiated
      // dispute, distinct from a merchant/customer-initiated refund, whose `action` is `'refund'`
      // and settles via the adjustment.updated case below). Unlike a refund, a chargeback has no
      // merchant approval step to wait on, so this alerts immediately on creation rather than
      // waiting for a terminal status — an operator wants to know AS SOON AS a dispute lands, not
      // after it settles. A refund that Paddle approves automatically is created as `approved` and
      // gets no adjustment.updated ("Listen for adjustment.created to make sure you see every
      // adjustment", developer.paddle.com, adjustment.updated), so it is read here. One created as
      // `pending_approval` is a no-op until adjustment.updated below.
      if (readString(obj.action) !== "chargeback") {
        return readApprovedRefund(event, accountId, onWarn);
      }
      return {
        type: "chargeback.detected",
        sourceEventId: event.event_id,
        accountId,
        // The disputed transaction id — the same join key a refund's paymentId would carry.
        paymentId: readString(obj.transaction_id),
        amountDisputed: readAdjustmentTotal(obj),
        currency: readString(obj.currency_code, "usd"),
      };
    }
    case "adjustment.updated":
      // Most refunds settle here: created as `pending_approval`, then Paddle moves them to
      // `approved`/`rejected`.
      return readApprovedRefund(event, accountId, onWarn);
    default:
      return null;
  }
}
