// The rule: a refund or chargeback is only acted on for the account that paid. Paddle leaves the account
// out of these webhooks, so it has to come from the transaction, or the call fails.
import { afterEach, describe, expect, test } from "bun:test";
import {
  ConfigError,
  InternalError,
  ValidationError,
} from "@caisson-sh/kernel";
import { fetchPaddleAccountId, parsePaddleEvent } from "./index.ts";

const TXN = "txn_01ghvjq8hbjyf4cyfkqxa676pq";
/** The documented fields of an adjustment. There is no `custom_data` among them. */
const adjustment = {
  id: "adj_01ghvjt9dbpnndeqjve8cktgqs",
  type: "full",
  transaction_id: TXN,
  subscription_id: null,
  customer_id: "ctm_01ghbm8g2qxsjp07p5ywsy61cs",
  reason: "requested",
  currency_code: "USD",
  status: "approved",
  totals: { total: "4900" },
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const requests: { url: string; authorization: string | null }[] = [];
function paddleAnswers(body: unknown, status = 200): void {
  requests.length = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({ url, authorization: headers.get("Authorization") });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const config = { apiKey: "pdl_example", env: "sandbox" } as const;

describe("fetchPaddleAccountId", () => {
  test("finds the account of a refund and of a chargeback, whose events have none", async () => {
    for (const action of ["refund", "chargeback"]) {
      const event = parsePaddleEvent({
        event_id: "evt_1",
        event_type: "adjustment.created",
        data: { ...adjustment, action },
      });
      if (event === null || !("paymentId" in event)) {
        throw new Error("expected an event with a paymentId");
      }
      expect(event.accountId).toBe("");
      paddleAnswers({
        data: { id: TXN, custom_data: { account_id: "acct_a" } },
      });
      expect(await fetchPaddleAccountId(config, event.paymentId)).toBe(
        "acct_a",
      );
      expect(requests).toEqual([
        {
          url: `https://sandbox-api.paddle.com/transactions/${TXN}`,
          authorization: "Bearer pdl_example",
        },
      ]);
    }
  });

  test("says that the apiKey is missing instead of asking Paddle without one", async () => {
    paddleAnswers({}, 403);
    for (const apiKey of ["", " "]) {
      await expect(
        fetchPaddleAccountId({ ...config, apiKey }, TXN),
      ).rejects.toBeInstanceOf(ConfigError);
    }
    expect(requests).toEqual([]);
  });

  test("fails instead of returning an empty account", async () => {
    for (const body of [
      { data: { id: TXN, custom_data: null } },
      { data: { id: TXN, custom_data: { account_id: "" } } },
      {},
    ]) {
      paddleAnswers(body);
      await expect(fetchPaddleAccountId(config, TXN)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    paddleAnswers({}, 403);
    await expect(fetchPaddleAccountId(config, TXN)).rejects.toBeInstanceOf(
      InternalError,
    );
  });

  test("sends no request for something that is not a transaction id", async () => {
    paddleAnswers({});
    for (const id of ["", "../customers", "txn_1?include=customer", "sub_1"]) {
      await expect(fetchPaddleAccountId(config, id)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(requests).toEqual([]);
  });
});
