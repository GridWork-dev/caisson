# @caisson-sh/alerting

Decides whether an alert goes out now, then sends it by email, webhook, Slack, Discord or Telegram and logs what happened, for TypeScript apps that notify people about problems.

## Install

```sh
npm install @caisson-sh/alerting
```

Runs on a server (Node or Bun), not in a browser. For browsers there is `@caisson-sh/alerting/browser`, without the sending channels.

## Example

```ts
import {
  createCaptureChannel,
  createInMemoryAuditSink,
  processAlert,
  type AlertEvent,
} from "@caisson-sh/alerting";

// Both keep their data in memory. In an app, use createSlackChannel({ webhookUrl }) and your own log.
const channel = createCaptureChannel();
const auditSink = createInMemoryAuditSink();

const event: AlertEvent = {
  id: "evt-1",
  type: "system.error_rate_high",
  severity: "warning",
  tenantId: "tenant-a",
  recipient: "oncall@example.com",
  dedupeKey: "api-errors",
  title: "Error rate above 5%",
  body: "The API returned 212 errors in ten minutes.",
  createdAt: Date.parse("2026-01-15T04:00:00Z"),
};

const send = (alert: AlertEvent, openIncidents: { dedupeKey: string }[] = []) =>
  processAlert(alert, {
    openIncidents,
    recentCount: 0,
    ratePolicy: { maxPerWindow: 5 },
    recipientTz: "America/New_York",
    quietPolicy: { startHour: 22, endHour: 7 },
    now: new Date("2026-01-15T04:00:00Z"), // 23:00 in New York
    channels: [channel],
    auditSink,
  });

const critical: AlertEvent = { ...event, severity: "critical" };
console.log("warning at night:", (await send(event)).outcome);
console.log("critical at night:", (await send(critical)).outcome);
console.log(
  "already open:",
  (await send(critical, [{ dedupeKey: "api-errors" }])).outcome,
);
console.log(
  `${channel.delivered.length} sent, ${auditSink.rows.length} logged`,
);
```

Prints:

```text
warning at night: held
critical at night: delivered
already open: suppressed
1 sent, 3 logged
```

## What it gives you

- `processAlert`: checks for a repeat, then the rate cap, then quiet hours. It sends if all three pass, and writes one log row either way.
- `deliverImmediate`: the same without the three checks.
- `dedup`, `rateCap`, `quietHours`: the checks on their own. They do no I/O.
- `createWebhookChannel`, `createSlackChannel`, `createDiscordChannel`, `createTelegramChannel`: send over HTTPS. The webhook can sign its body with HMAC-SHA256, as hex in the `x-alert-signature` header.
- `createEmailChannel`: sends through a sender from [email](../email/README.md) or your own.
- `deliverAll`: runs all channels at once. One that fails does not stop the others.
- `AlertEventSchema`: checks the shape and length of an event from outside.
- `createCaptureChannel`, `createInMemoryAuditSink`: in-memory stand-ins for tests.

## What it does not do

- It remembers nothing. You load the open incidents and the recent send count, and you store the new ones. Repeats are matched on `dedupeKey` alone, so pass only the incidents of that tenant (one customer's data).
- It does not send held or rate-capped alerts later. You get `held` or `digested` back and must send them yourself. The log row has no title or text, so keep the event.
- `delivered` means at least one channel worked, `failed` that none did. A failed channel does not throw and is not retried: look for `ok: false` in `deliveries`. A channel that has not answered after 30 seconds counts as failed, but the message may still arrive. Set `deliveryTimeoutMs` for another limit.
- `critical` skips quiet hours only. A repeat or a full rate cap still stops a critical alert.
- It has no database log. You write the `AlertAuditSink`. The table is in `src/migrations` in the package: apply the three files in order, before you deploy this version. They need a Postgres role named `app`, and `app.current_account` set to the tenant, or reads return no rows and inserts fail. If your sink throws, `processAlert` throws, even when messages already went out.
- It does not check the event. Call `AlertEventSchema.parse` first. With a wrong time zone name, an alert that is not critical throws instead of being sent.

What leaves your machine, with nothing removed or masked:

- Webhook: the whole event as JSON, with tenant, recipient and `dedupeKey`.
- Slack and Telegram: severity, title and text, not shortened. A Telegram message is cut at 4096 characters. Discord: title and the first 4096 characters of the text.
- Email: recipient, severity, title and text, to the sender you pass in. The senders in `email` have no alert template: the subject is `alert.<type>` and the text is JSON.

All addresses except email must be public and use `https`. The host name is looked up before each send, private addresses are refused, and redirects are not followed. A DNS answer that changes between lookup and request can still get past this.

## Where it runs

- `@caisson-sh/alerting`: Node and Bun. It does not work in a browser bundle.
- `@caisson-sh/alerting/browser`: also browsers. It has the checks, `processAlert` and the in-memory stand-ins, and no sending channels.
- The checks need no service. Each channel needs its own address or token.

## Status

Version 0.4.0, not released yet. npm has 0.3.3, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
