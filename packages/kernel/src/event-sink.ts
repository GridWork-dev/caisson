// The base operational-telemetry EventSink port. The ONE contract every edition emits structured
// ops events through — spend, latency, eval scores, guardrail blocks, generation events. The port
// is swappable: the default transport is OTel → Postgres, but a caller repoints the backend without
// touching any emit site.
//
// Two invariants are load-bearing and asserted in the tests:
//   1. Redaction is applied ONCE, here at the sink, — no SQL, no stack trace, and no secret ever
//      lands in an emitted event. It is not re-litigated per edition.
//   2. The WORM audit chain is NEVER routed through this sink. Compliance evidence has a different
//      trust + retention model than mutable, drop-able ops logs; the two never share a write path.
//      This module MUST NOT import or reference `audit-chain` (a test enforces it).
import { z } from "zod";
import { fetchWithTimeout } from "./fetch.ts";
import { InternalError } from "./errors.ts";
import { strictObject } from "./schema.ts";
import { plainForm } from "./scrub-deep.ts";
import { mapFields } from "./scrub-keys.ts";
import { scrubForEgress } from "./secret-scrub.ts";

/** A single structured operational event. `attributes` is OTel-style free-form key/value telemetry. */
export interface OpsEvent {
  /** Event name (OTel log-record body), e.g. `gen.completed`, `guardrail.blocked`. */
  readonly name: string;
  /** ISO-8601 emit timestamp. */
  readonly timestamp: string;
  /** Owning tenant, when the event is tenant-scoped. */
  readonly tenantId?: string;
  /** Free-form telemetry attributes. Redacted at the sink before it ever leaves the process. */
  readonly attributes: Readonly<Record<string, unknown>>;
}

/** Boundary schema for an externally-supplied event (`.strict()` — unknown envelope keys rejected). */
export const opsEventSchema = strictObject({
  name: z.string().min(1).max(200),
  timestamp: z.string().datetime(),
  tenantId: z.string().min(1).max(200).optional(),
  attributes: z.record(z.string(), z.unknown()),
});

/** The sink port. Editions emit INTO it; a transport (in-memory, noop, OTel→Postgres) backs it. */
export interface EventSink {
  emit(event: OpsEvent): void | Promise<void>;
}

// --- redaction, applied once at the sink ---------------------------------------------

/** Keys whose value is a credential — the whole value is dropped regardless of type. */
const SENSITIVE_KEY =
  /(?:secret|token|password|passwd|api[_-]?key|apikey|authorization|bearer|credential|private[_-]?key|access[_-]?key|session)/i;
/** Names that only sound like a credential: the standard AI usage counts and the session id. */
const TELEMETRY_KEY = /^(?:gen_ai\.usage\.[a-z_.]+|session\.id)$/;
/** `maxTokens`, `input_tokens`: a number under such a name is a count. */
const TOKEN_COUNT = /tokens$/i;

function isSensitive(key: string, value: unknown): boolean {
  if (TELEMETRY_KEY.test(key)) return false;
  const name = typeof value === "number" ? key.replace(TOKEN_COUNT, "") : key;
  return SENSITIVE_KEY.test(name);
}
/**
 * A SQL statement (a leaked query string) never belongs in an ops event: a verb, then a clause
 * keyword anywhere after it. Two patterns instead of one `verb[\s\S]*clause` pattern, which rescans
 * to the end of the string from every verb when no clause keyword follows.
 */
const SQL_VERB =
  /\b(?:select|insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i;
const SQL_CLAUSE = /\b(?:from|into|table|where|values|set|join)\b/gi;

function isSqlStatement(value: string): boolean {
  const verb = SQL_VERB.exec(value);
  if (verb === null) return false;
  // Any later verb ends after the first one, so the first verb decides.
  SQL_CLAUSE.lastIndex = verb.index + verb[0].length;
  return SQL_CLAUSE.test(value);
}
/**
 * A stack-trace frame (`\n    at fn (file:line:col)`). The indent excludes newlines, so the match
 * starts at the last newline before `at`: the same strings match as with `\n\s*at`, but a long run
 * of blank lines is scanned once instead of once per newline.
 */
const STACK_FRAME = /\n[^\S\n]*at\s+\S/;

function redactValue(value: unknown, key?: string): unknown {
  if (key !== undefined && isSensitive(key, value)) return "[REDACTED]";
  if (typeof value === "string") {
    if (STACK_FRAME.test(value)) return "[REDACTED:STACK]";
    if (isSqlStatement(value)) return "[REDACTED:SQL]";
    return scrubForEgress(value);
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v));
  if (value !== null && typeof value === "object") {
    const plain = plainForm(value);
    if (plain !== value) return redactValue(plain);
    return mapFields(value, (k, v) => redactValue(v, k));
  }
  return value;
}

/**
 * Return a redacted copy of an event: every attribute (recursively) has secrets, SQL statements, and
 * stack traces stripped. Applied exactly once, by the sink, before an event is stored or exported.
 */
export function redactEvent(event: OpsEvent): OpsEvent {
  const attributes = redactValue(event.attributes) as Record<string, unknown>;
  const base: OpsEvent = {
    name: event.name,
    timestamp: event.timestamp,
    attributes,
  };
  return event.tenantId === undefined
    ? base
    : { ...base, tenantId: event.tenantId };
}

// --- Built-in transports ----------------------------------------------------------------------

/** In-memory sink for tests + local development. Captures redacted events for assertion. */
export class InMemoryEventSink implements EventSink {
  readonly #events: OpsEvent[] = [];
  emit(event: OpsEvent): void {
    this.#events.push(redactEvent(event));
  }
  get events(): readonly OpsEvent[] {
    return this.#events;
  }
  clear(): void {
    this.#events.length = 0;
  }
}

/** Drops every event. The fail-open default when no transport is configured. */
export class NoopEventSink implements EventSink {
  emit(_event: OpsEvent): void {
    /* intentionally drops */
  }
}

/**
 * The export seam: `(url, init, timeoutMs) => Response`. Defaults to `fetchWithTimeout`; tests
 * inject a double so CI never makes a live network call (OTel export is a test-doubled seam).
 */
export type OtlpSend = (
  url: string,
  init: RequestInit,
  timeoutMs: number,
) => Promise<Response>;

const defaultSend: OtlpSend = (url, init, timeoutMs) =>
  fetchWithTimeout(url, init, { timeoutMs });

export interface OtelPostgresSinkOptions {
  /** OTLP/HTTP logs endpoint of the collector that lands events in Postgres. */
  readonly endpoint: string;
  /** Per-export timeout (default 10s). */
  readonly timeoutMs?: number;
  /** Injectable transport — defaults to `fetchWithTimeout`; test-doubled in CI. */
  readonly send?: OtlpSend;
}

/** OTel → Postgres transport behind the port. Redacts, then exports one OTLP log record per event. */
export class OtelPostgresEventSink implements EventSink {
  readonly #endpoint: string;
  readonly #timeoutMs: number;
  readonly #send: OtlpSend;

  constructor(opts: OtelPostgresSinkOptions) {
    this.#endpoint = opts.endpoint;
    this.#timeoutMs = opts.timeoutMs ?? 10_000;
    this.#send = opts.send ?? defaultSend;
  }

  async emit(event: OpsEvent): Promise<void> {
    const redacted = redactEvent(event);
    const res = await this.#send(
      this.#endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toOtlpLogPayload(redacted)),
      },
      this.#timeoutMs,
    );
    if (!res.ok) {
      throw new InternalError(`event-sink: OTLP export failed (${res.status})`);
    }
  }
}

function toOtlpAttributes(
  attrs: Readonly<Record<string, unknown>>,
): Array<{ key: string; value: { stringValue: string } }> {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: {
      stringValue: typeof value === "string" ? value : JSON.stringify(value),
    },
  }));
}

/** Build a minimal OTLP/HTTP logs payload (OTel GenAI semconv wire shape) for one redacted event. */
function toOtlpLogPayload(event: OpsEvent): Record<string, unknown> {
  const resourceAttributes =
    event.tenantId === undefined
      ? []
      : [{ key: "tenant.id", value: { stringValue: event.tenantId } }];
  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes },
        scopeLogs: [
          {
            scope: { name: "@caisson-sh/kernel" },
            logRecords: [
              {
                timeUnixNano: `${Date.parse(event.timestamp) * 1_000_000}`,
                body: { stringValue: event.name },
                attributes: toOtlpAttributes(event.attributes),
              },
            ],
          },
        ],
      },
    ],
  };
}
