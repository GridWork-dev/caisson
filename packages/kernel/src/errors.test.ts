import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchGolden } from "@caisson-sh/testing";
import {
  AuthzError,
  CaissonError,
  ConflictError,
  GuardrailError,
  InsufficientCreditsError,
  InternalError,
  TenancyError,
  isCaissonError,
  isUniqueViolation,
  toErrorResponse,
} from "./index.ts";
import type * as errors from "./errors.ts";

describe("CaissonError model", () => {
  test("each subclass carries a stable code + http status", () => {
    expect(new AuthzError().httpStatus).toBe(403);
    expect(new ConflictError().code).toBe("conflict");
    // Tenancy denial fails closed as 404, never 403 (no cross-tenant existence leak).
    expect(new TenancyError().httpStatus).toBe(404);
    expect(new TenancyError().code).toBe("not_found");
  });

  test("InsufficientCreditsError is 402 with integer required/balance", () => {
    const err = new InsufficientCreditsError(50, 10);
    expect(err.httpStatus).toBe(402);
    expect(err.details).toEqual({ required: 50, balance: 10 });
    expect(isCaissonError(err)).toBe(true);
  });

  test("toErrorResponse renders the 402 credit-gate envelope (golden)", () => {
    matchGolden(
      import.meta.url,
      "insufficient-credits-402",
      toErrorResponse(new InsufficientCreditsError(50, 10)),
    );
  });

  test("GuardrailError is 422 with metadata-only stage/category details", () => {
    const err = new GuardrailError("input", "pii");
    expect(err.httpStatus).toBe(422);
    expect(err.code).toBe("guardrail_blocked");
    expect(err.details).toEqual({ stage: "input", category: "pii" });
    expect(isCaissonError(err)).toBe(true);
  });

  test("toErrorResponse renders the 422 guardrail envelope — no flagged content", () => {
    expect(toErrorResponse(new GuardrailError("output", "injection"))).toEqual({
      status: 422,
      body: {
        error: {
          code: "guardrail_blocked",
          message: "Request blocked by a guardrail",
          details: { stage: "output", category: "injection" },
        },
      },
    });
  });

  test("an unknown throw collapses to a generic 500 — no leak", () => {
    const out = toErrorResponse(new Error("boom: SELECT * FROM secrets"));
    expect(out.status).toBe(500);
    expect(out.body).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
    });
  });

  test("a CaissonError 500 still does not echo details unless set", () => {
    expect(toErrorResponse(new InternalError())).toEqual({
      status: 500,
      body: {
        error: { code: "internal_error", message: "Internal server error" },
      },
    });
  });

  test("an error made by another copy of the package keeps its status", async () => {
    const dir = mkdtempSync(join(tmpdir(), "second-kernel-"));
    copyFileSync(join(import.meta.dir, "errors.ts"), join(dir, "errors.ts"));
    const other = (await import(join(dir, "errors.ts"))) as typeof errors;
    rmSync(dir, { recursive: true });
    class QuotaError extends other.CaissonError {
      readonly code = "quota_reached";
      readonly httpStatus = 429;
    }
    for (const [err, status] of [
      [new other.AuthnError(), 401],
      [new QuotaError("Quota reached"), 429],
    ] as const) {
      expect(err).not.toBeInstanceOf(CaissonError);
      expect(toErrorResponse(err)).toEqual({
        status,
        body: { error: { code: err.code, message: err.message } },
      });
    }
  });

  test.each([
    ["not_found", 404],
    ["artifact_exists", 409],
    ["evidence_pack_blocked", 422],
    ["spend_cap_reached", 402],
    ["claim_ceiling_exceeded", 422],
    ["structured_generate_failed", 422],
    ["orphaned_reservation", 402],
    ["tool_retired", 410],
  ])(
    "%s from a package with kernel 0.10.1 keeps its status",
    (code, httpStatus) => {
      // That version has no mark on its errors.
      const thrown = Object.assign(new Error("Reason"), { code, httpStatus });
      expect(toErrorResponse(thrown)).toEqual({
        status: httpStatus,
        body: { error: { code, message: "Reason" } },
      });
    },
  );

  test("an error of another library is never shown to the client", () => {
    for (const fields of [
      { code: "ECONNREFUSED" },
      { code: "ECONNREFUSED", httpStatus: undefined },
      { code: "not_found", httpStatus: 500 },
      { code: "not_found", status: 404 },
      { code: "db_error", httpStatus: 404 },
    ]) {
      const err = Object.assign(new Error("connect 10.0.0.5:5432"), fields);
      expect(isCaissonError(err)).toBe(false);
      expect(toErrorResponse(err).body.error.message).toBe(
        "Internal server error",
      );
    }
    expect(isCaissonError({ code: "not_found", httpStatus: 404 })).toBe(false);
  });

  test("isUniqueViolation detects Postgres 23505", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isUniqueViolation(new Error("x"))).toBe(false);
  });
});
