// src/campaign.test.ts — unit proof for the access-review boundary + the pure decision scan. Schema
// cases run through `parseStrict` directly; the deps-untouched cases run the real kernel functions
// against throwing stubs, proving validation precedes every DB/chain touch — the same split
// @caisson-sh/compliance's impersonation kernel uses (session.test.ts). The DB-backed lifecycle
// (open/decide/close, deadline behavior, RLS) is proven in campaign.integration.test.ts.
import { describe, expect, test } from "bun:test";
import {
  ConflictError,
  ValidationError,
  parseStrict,
  type AuditChainEntry,
} from "@caisson-sh/kernel";
import {
  closeCampaignSchema,
  openCampaignSchema,
  recordDecisionSchema,
} from "./schema.ts";
import {
  closeCampaign,
  openCampaign,
  recordDecision,
  type CampaignDeps,
} from "./campaign.ts";
import {
  CAMPAIGN_CLOSED_RECORD,
  CAMPAIGN_DECISION_RECORD,
  CAMPAIGN_OPENED_RECORD,
  evaluateCampaignClose,
  scanCampaignDecisions,
} from "./decisions.ts";

const ACCOUNT = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CAMPAIGN = "1a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

function validOpenInput(): Record<string, unknown> {
  return {
    accountId: ACCOUNT,
    reviewerId: "reviewer-9",
    reviewees: ["user-1", "user-2"],
    deadlineMs: 7 * 24 * 60 * 60 * 1000,
  };
}

describe("openCampaignSchema — fail-closed boundary", () => {
  test("accepts a well-formed input", () => {
    expect(() =>
      parseStrict(openCampaignSchema, validOpenInput()),
    ).not.toThrow();
  });

  const rejected: Array<[string, Record<string, unknown>]> = [
    ["empty reviewees", { ...validOpenInput(), reviewees: [] }],
    [
      "duplicate reviewees",
      { ...validOpenInput(), reviewees: ["user-1", "user-1"] },
    ],
    ["deadlineMs 0", { ...validOpenInput(), deadlineMs: 0 }],
    ["negative deadlineMs", { ...validOpenInput(), deadlineMs: -1 }],
    ["non-integer deadlineMs", { ...validOpenInput(), deadlineMs: 1000.5 }],
    [
      "deadlineMs over the one-year ceiling",
      { ...validOpenInput(), deadlineMs: 366 * 24 * 60 * 60 * 1000 },
    ],
    ["non-uuid accountId", { ...validOpenInput(), accountId: "acct_a" }],
    ["empty reviewerId", { ...validOpenInput(), reviewerId: "" }],
    ["unknown extra field (.strict())", { ...validOpenInput(), role: "admin" }],
  ];
  for (const [name, input] of rejected) {
    test(`rejects ${name}`, () => {
      expect(() => parseStrict(openCampaignSchema, input)).toThrow(
        ValidationError,
      );
    });
  }
});

describe("recordDecisionSchema / closeCampaignSchema — fail-closed boundary", () => {
  test("recordDecisionSchema rejects an unknown decision value", () => {
    expect(() =>
      parseStrict(recordDecisionSchema, {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        actorId: "reviewer-9",
        revieweeId: "user-1",
        decision: "deny",
      }),
    ).toThrow(ValidationError);
  });

  test("recordDecisionSchema rejects a missing or blank actorId with a clear message", () => {
    for (const badInput of [
      {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        revieweeId: "user-1",
        decision: "approve",
      },
      {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        actorId: "   ",
        revieweeId: "user-1",
        decision: "approve",
      },
    ]) {
      let caught: unknown;
      try {
        parseStrict(recordDecisionSchema, badInput);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      const issues = (caught as ValidationError).details?.["issues"] as
        | Array<{ path: string; message: string }>
        | undefined;
      expect(issues?.[0]?.path).toBe("actorId");
      expect(issues?.[0]?.message).toMatch(/actorId/i);
    }
  });

  test("closeCampaignSchema rejects an unknown extra field", () => {
    expect(() =>
      parseStrict(closeCampaignSchema, {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        force: true,
      }),
    ).toThrow(ValidationError);
  });
});

function throwingDeps(): CampaignDeps {
  return {
    db: {
      transaction: () => {
        throw new Error("db must not be touched before validation");
      },
    },
    chain: {
      append: () => {
        throw new Error("chain must not be touched before validation");
      },
      load: () => {
        throw new Error("chain must not be touched before validation");
      },
    },
  };
}

describe("validation precedes all I/O", () => {
  test("openCampaign never touches the DB or the chain on invalid input", async () => {
    await expect(
      openCampaign(throwingDeps(), {
        ...validOpenInput(),
        reviewees: [],
      } as never),
    ).rejects.toThrow(ValidationError);
  });

  test("recordDecision never touches the DB or the chain on invalid input", async () => {
    await expect(
      recordDecision(throwingDeps(), {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        actorId: "reviewer-9",
        revieweeId: "user-1",
        decision: "deny",
      } as never),
    ).rejects.toThrow(ValidationError);

    await expect(
      recordDecision(throwingDeps(), {
        accountId: ACCOUNT,
        campaignId: CAMPAIGN,
        revieweeId: "user-1",
        decision: "approve",
      } as never),
    ).rejects.toThrow(ValidationError);
  });

  test("closeCampaign never touches the DB or the chain on invalid input", async () => {
    await expect(
      closeCampaign(throwingDeps(), {
        accountId: "not-a-uuid",
        campaignId: CAMPAIGN,
      } as never),
    ).rejects.toThrow(ValidationError);
  });
});

function decisionEntry(
  seq: number,
  campaignId: string,
  revieweeId: string,
  decision: "approve" | "revoke",
  reviewerId?: string,
): AuditChainEntry {
  return {
    seq,
    prevHash: seq === 0 ? null : `h${seq - 1}`,
    hash: `h${seq}`,
    payload: {
      kind: CAMPAIGN_DECISION_RECORD,
      campaignId,
      ...(reviewerId !== undefined ? { reviewerId } : {}),
      revieweeId,
      decision,
    },
  };
}

describe("scanCampaignDecisions — pure, flag-never-guess", () => {
  test("takes the latest decision per reviewee and flags the rest unresolved", () => {
    const entries = [
      decisionEntry(0, CAMPAIGN, "alice", "approve"),
      decisionEntry(1, CAMPAIGN, "bob", "revoke"),
      decisionEntry(2, CAMPAIGN, "alice", "revoke"), // alice revises her decision
      decisionEntry(3, "some-other-campaign", "carol", "approve"), // must never bleed in
    ];
    const scan = scanCampaignDecisions(entries, CAMPAIGN, [
      "alice",
      "bob",
      "carol",
      "dave",
    ]);
    expect(scan.decisions.get("alice")).toBe("revoke");
    expect(scan.decisions.get("bob")).toBe("revoke");
    expect(scan.decisions.has("carol")).toBe(false);
    expect(scan.unresolved).toEqual(["carol", "dave"]);
  });

  test("an empty chain leaves every reviewee unresolved, never approved", () => {
    const scan = scanCampaignDecisions([], CAMPAIGN, ["alice", "bob"]);
    expect(scan.unresolved).toEqual(["alice", "bob"]);
    expect(scan.decisions.size).toBe(0);
  });

  test("a non-decision entry (e.g. campaign.opened) is ignored, not mis-parsed", () => {
    const entries: AuditChainEntry[] = [
      {
        seq: 0,
        prevHash: null,
        hash: "h0",
        payload: {
          kind: "access-review.campaign.opened",
          campaignId: CAMPAIGN,
        },
      },
    ];
    const scan = scanCampaignDecisions(entries, CAMPAIGN, ["alice"]);
    expect(scan.unresolved).toEqual(["alice"]);
  });

  test("stops at campaign.closed and reports late entries without applying them", () => {
    const entries: AuditChainEntry[] = [
      {
        seq: 0,
        prevHash: null,
        hash: "h0",
        payload: {
          kind: CAMPAIGN_OPENED_RECORD,
          campaignId: CAMPAIGN,
          reviewerId: "reviewer-1",
        },
      },
      decisionEntry(1, CAMPAIGN, "alice", "approve", "reviewer-1"),
      {
        seq: 2,
        prevHash: "h1",
        hash: "h2",
        payload: {
          kind: CAMPAIGN_CLOSED_RECORD,
          campaignId: CAMPAIGN,
          closedAt: "2026-07-20T00:00:00.000Z",
          reason: "deadline",
          unresolved: ["bob"],
        },
      },
      decisionEntry(3, CAMPAIGN, "bob", "approve", "reviewer-1"),
      decisionEntry(4, CAMPAIGN, "alice", "revoke", "reviewer-1"),
    ];
    const scan = scanCampaignDecisions(entries, CAMPAIGN, ["alice", "bob"]);
    expect(scan.decisions.get("alice")).toBe("approve");
    expect(scan.decisions.has("bob")).toBe(false);
    expect(scan.unresolved).toEqual(["bob"]);
    expect(scan.lateEntries.map((e) => e.seq)).toEqual([3, 4]);
    expect(scan.ignoredReviewerEntries).toEqual([]);
  });

  test("ignores decision entries from other reviewers or missing reviewerId (explicit option or campaign.opened)", () => {
    const entries: AuditChainEntry[] = [
      {
        seq: 0,
        prevHash: null,
        hash: "h0",
        payload: {
          kind: CAMPAIGN_OPENED_RECORD,
          campaignId: CAMPAIGN,
          reviewerId: "reviewer-1",
        },
      },
      decisionEntry(1, CAMPAIGN, "alice", "approve", "reviewer-1"),
      decisionEntry(2, CAMPAIGN, "alice", "revoke", "reviewer-impostor"),
      decisionEntry(3, CAMPAIGN, "bob", "approve"), // missing reviewerId
    ];

    // Derived automatically from campaign.opened
    const derived = scanCampaignDecisions(entries, CAMPAIGN, ["alice", "bob"]);
    expect(derived.decisions.get("alice")).toBe("approve");
    expect(derived.decisions.has("bob")).toBe(false);
    expect(derived.unresolved).toEqual(["bob"]);
    expect(derived.ignoredReviewerEntries.map((e) => e.seq)).toEqual([2, 3]);

    // Explicit reviewerId option also works without a campaign.opened record
    const explicit = scanCampaignDecisions(
      entries.slice(1),
      CAMPAIGN,
      ["alice", "bob"],
      { reviewerId: "reviewer-1" },
    );
    expect(explicit.decisions.get("alice")).toBe("approve");
    expect(explicit.unresolved).toEqual(["bob"]);
    expect(explicit.ignoredReviewerEntries.map((e) => e.seq)).toEqual([2, 3]);
  });
});

describe("evaluateCampaignClose — the extracted close guard closeCampaign throws through", () => {
  const complete = {
    decisions: new Map<string, "approve" | "revoke">(),
    unresolved: [] as readonly string[],
  };
  const partial = {
    decisions: new Map<string, "approve" | "revoke">(),
    unresolved: ["alice", "bob"] as readonly string[],
  };

  test("refuses while incomplete and not due, with the typed ConflictError", () => {
    const verdict = evaluateCampaignClose(partial, CAMPAIGN, false);
    if (verdict.outcome !== "refused") {
      throw new Error("expected a refusal");
    }
    expect(verdict.error).toBeInstanceOf(ConflictError);
    expect(verdict.error.code).toBe("conflict");
    expect(verdict.error.httpStatus).toBe(409);
    expect(verdict.error.details?.["campaignId"]).toBe(CAMPAIGN);
  });

  test("closes 'completed' when every reviewee decided", () => {
    expect(evaluateCampaignClose(complete, CAMPAIGN, false)).toEqual({
      outcome: "closed",
      reason: "completed",
      unresolved: [],
    });
  });

  test("closes 'deadline' with the undecided still listed, never approved", () => {
    expect(evaluateCampaignClose(partial, CAMPAIGN, true)).toEqual({
      outcome: "closed",
      reason: "deadline",
      unresolved: ["alice", "bob"],
    });
  });

  test("'completed' wins when the campaign is both complete and due", () => {
    const verdict = evaluateCampaignClose(complete, CAMPAIGN, true);
    expect(verdict.outcome === "closed" && verdict.reason).toBe("completed");
  });
});
