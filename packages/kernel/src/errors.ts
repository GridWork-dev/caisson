// Typed error model. One hierarchy every package throws from, so errors propagate across the
// package graph with a stable `code` and a mapped HTTP status. Any other error becomes a plain 500, so
// its text and stack never reach a client.

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

// Caisson packages name each other with an exact version, so one application can hold two copies of this
// file, and `instanceof` only knows the classes of its own copy. The mark is the same in every copy.
const CAISSON_ERROR = Symbol.for("@caisson-sh/kernel/error");
/**
 * Copies up to 0.10.1 have no mark. Their errors are known by a code together with its status: first those of
 * this file, then those that other packages had defined on such a copy. Later ones carry the mark.
 */
const UNMARKED_ERRORS: ReadonlyMap<unknown, number> = new Map([
  ["validation_error", 400],
  ["unauthenticated", 401],
  ["insufficient_credits", 402],
  ["forbidden", 403],
  ["not_entitled", 403],
  ["not_found", 404],
  ["conflict", 409],
  ["guardrail_blocked", 422],
  ["rate_limited", 429],
  ["config_error", 500],
  ["internal_error", 500],
  ["artifact_exists", 409], // audit-worm
  ["evidence_pack_blocked", 422], // compliance-core
  ["spend_cap_reached", 402], // ai-meter
  ["claim_ceiling_exceeded", 422], // guardrails
  ["structured_generate_failed", 422], // ai-kit
  ["orphaned_reservation", 402], // ai-kit
  ["tool_retired", 410], // mcp-server
]);

/** Base of the hierarchy. `details` and `message` go to the client as given: the thrower must
 * keep SQL, stacks and secrets out of them. */
export abstract class CaissonError extends Error {
  static {
    // Not a class member, or the types of two copies would not fit together.
    Object.defineProperty(this.prototype, CAISSON_ERROR, { value: true });
  }

  abstract readonly code: string;
  abstract readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    if (details !== undefined) this.details = details;
  }
}

export class ValidationError extends CaissonError {
  readonly code = "validation_error";
  readonly httpStatus = 400;
}

export class AuthnError extends CaissonError {
  readonly code = "unauthenticated";
  readonly httpStatus = 401;
  constructor(message = "Unauthenticated", details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class AuthzError extends CaissonError {
  readonly code = "forbidden";
  readonly httpStatus = 403;
  constructor(message = "Forbidden", details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class EntitlementError extends CaissonError {
  readonly code = "not_entitled";
  readonly httpStatus = 403;
  constructor(message = "Not entitled", details?: Record<string, unknown>) {
    super(message, details);
  }
}

/** The credit gate. HTTP 402 with integer `required`/`balance`. */
export class InsufficientCreditsError extends CaissonError {
  readonly code = "insufficient_credits";
  readonly httpStatus = 402;
  constructor(
    required: number,
    balance: number,
    message = "Insufficient credits",
  ) {
    super(message, { required, balance });
  }
}

export class NotFoundError extends CaissonError {
  readonly code = "not_found";
  readonly httpStatus = 404;
  constructor(message = "Not found", details?: Record<string, unknown>) {
    super(message, details);
  }
}

/**
 * RLS / tenant-isolation denial. Fail-closed as **404, never 403** — a 403 would leak that the row
 * exists in another tenant.
 */
export class TenancyError extends CaissonError {
  readonly code = "not_found";
  readonly httpStatus = 404;
  constructor(message = "Not found", details?: Record<string, unknown>) {
    super(message, details);
  }
}

/** Unique-constraint conflict — Postgres 23505 maps here. */
export class ConflictError extends CaissonError {
  readonly code = "conflict";
  readonly httpStatus = 409;
  constructor(message = "Conflict", details?: Record<string, unknown>) {
    super(message, details);
  }
}

/**
 * A guardrail block. HTTP 422 — the request reached a valid endpoint and parsed, but a moderation
 * / PII / injection / secret / custom guard tripped at the gateway's input or output leg (P3 AI
 * Production Kit). **Metadata only**: `details` carries the `stage` + `category` the dashboard
 * charts by, NEVER the flagged content, matched text, or secret span — echoing them would defeat
 * the redaction the guard exists to enforce (mirrors `guardrailBlockSchema`).
 */
export class GuardrailError extends CaissonError {
  readonly code = "guardrail_blocked";
  readonly httpStatus = 422;
  constructor(
    stage: "input" | "output",
    category: "moderation" | "pii" | "injection" | "secret" | "custom",
    message = "Request blocked by a guardrail",
  ) {
    super(message, { stage, category });
  }
}

export class RateLimitError extends CaissonError {
  readonly code = "rate_limited";
  readonly httpStatus = 429;
  constructor(message = "Rate limited", details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class ConfigError extends CaissonError {
  readonly code = "config_error";
  readonly httpStatus = 500;
}

export class InternalError extends CaissonError {
  readonly code = "internal_error";
  readonly httpStatus = 500;
  constructor(
    message = "Internal server error",
    details?: Record<string, unknown>,
  ) {
    super(message, details);
  }
}

/** True for the errors above and their subclasses, also when another copy of this package made them. */
export function isCaissonError(err: unknown): err is CaissonError {
  if (!(err instanceof Error)) return false;
  if (Reflect.get(err, CAISSON_ERROR) === true) return true;
  const { code, httpStatus } = err as { code?: unknown; httpStatus?: unknown };
  return httpStatus !== undefined && UNMARKED_ERRORS.get(code) === httpStatus;
}

/** Postgres unique-violation SQLSTATE. */
const PG_UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === PG_UNIQUE_VIOLATION
  );
}

/**
 * Render any thrown value to the `{ status, body }` a client gets. A `CaissonError` keeps its code,
 * status, message and details as they are: nothing is checked or removed here, so whoever throws one
 * puts only what the client may read into it. Anything else collapses to a generic 500 — the original
 * is the caller's to log server-side, never serialized to the client.
 */
export function toErrorResponse(err: unknown): {
  status: number;
  body: ErrorEnvelope;
} {
  if (isCaissonError(err)) {
    const error: ErrorEnvelope["error"] = {
      code: err.code,
      message: err.message,
    };
    if (err.details !== undefined) error.details = err.details;
    return { status: err.httpStatus, body: { error } };
  }
  return {
    status: 500,
    body: {
      error: { code: "internal_error", message: "Internal server error" },
    },
  };
}
