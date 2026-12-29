// src/campaign.integration.test.ts — the access-review lifecycle over a REAL Postgres.
//
// Runs the real migration set on PGlite (no Docker, no network) plus the REAL `AuditChainStore` +
// `LocalArtifactStore` from `@caisson-sh/audit-worm` — the same chain every other WORM-logged
// module rides, no new anchoring primitive. Proves three load-bearing behaviors:
//   1. round-trip — a membership snapshot opens a campaign, decisions record, and every row
//      verifies against the chain (`chain.verify`);
//   2. deadline — a campaign past its window closes with its undecided reviewee flagged
//      `unresolved`, never silently approved;
//   3. the schedule.ts tasks run the SAME operations end-to-end over a real `JobQueue`.
//
// Migration composition is test-only and hand-rolled rather than routed through the
// `@caisson-sh/migrate` package-layering composer: that composer earns its keep assembling an
// EDITION's multi-package migration DAG with global renumbering (see
// @caisson-sh/compliance/src/migrate/assemble.ts); this test only needs two known packages' raw SQL
// concatenated once, so it resolves audit-worm's `src/migrations` directory the same
// `fileURLToPath` + relative-join way that composer's own package-set declaration does.
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
// PGlite under CI runner load regularly crosses the 5s default; repo-wide standard treatment.
setDefaultTimeout(30_000);
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { newTestPg, type TestPg } from "@caisson-sh/testing";
import { AuthzError, ConflictError, ValidationError } from "@caisson-sh/kernel";
import { buildTenantPolicySql } from "@caisson-sh/tenancy-rls";
import { AuditChainStore, LocalArtifactStore } from "@caisson-sh/audit-worm";
import { createInMemoryQueue } from "@caisson-sh/jobs";
import {
  closeCampaign,
  finishCampaignClose,
  openCampaign,
  recordDecision,
  type CampaignDeps,
} from "./campaign.ts";
import {
  CAMPAIGN_CLOSED_RECORD,
  CAMPAIGN_DECISION_RECORD,
} from "./decisions.ts";
import { createCsvMembershipSnapshotSource } from "./snapshot.ts";
import {
  CAMPAIGN_CLOSE_TASK,
  CAMPAIGN_OPEN_TASK,
  defineCampaignCloseTask,
  defineCampaignOpenTask,
} from "./schedule.ts";

const T0 = new Date("2026-07-19T12:00:00.000Z");
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const AUDIT_WORM_MIGRATIONS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "audit-worm",
  "src",
  "migrations",
);

let tp: TestPg;
let tmpDir: string;
let chain: AuditChainStore;
let migrationSql: string;
/** Mutable injected clock — advanced per-test to prove deadline behavior without sleeping. */
let clock: Date;
let deps: CampaignDeps;

beforeAll(async () => {
  migrationSql =
    (await Bun.file(
      join(AUDIT_WORM_MIGRATIONS, "0001_audit_chain.sql"),
    ).text()) +
    (await Bun.file(join(AUDIT_WORM_MIGRATIONS, "0002_versions.sql")).text()) +
    (await Bun.file(
      join(AUDIT_WORM_MIGRATIONS, "0003_rls_nullif.sql"),
    ).text()) +
    (await Bun.file(
      join(AUDIT_WORM_MIGRATIONS, "0004_artifact_versions.sql"),
    ).text()) +
    (await Bun.file(
      new URL("./migrations/0001_access_review_campaign.sql", import.meta.url),
    ).text()) +
    (await Bun.file(
      new URL(
        "./migrations/0002_access_review_campaign_immutable_close.sql",
        import.meta.url,
      ),
    ).text());
  tp = await newTestPg();
  await tp.exec(migrationSql);
  tmpDir = await mkdtemp(join(tmpdir(), "access-review-"));
  const store = new LocalArtifactStore(tmpDir);
  clock = T0;
  chain = new AuditChainStore({ db: tp.pg, store, now: () => clock });
  deps = { db: tp.pg, chain, now: () => clock };
}, 120_000); // PGlite WASM init can be slow under parallel CI load — generous hook timeout.

afterAll(async () => {
  await tp.close();
  await rm(tmpDir, { recursive: true, force: true });
});

describe("access-review campaign lifecycle — real Postgres + the real audit-worm chain", () => {
  test("round-trip: snapshot in -> campaign opened -> decisions recorded -> WORM rows verify", async () => {
    const account = randomUUID();
    const snapshot = createCsvMembershipSnapshotSource(
      "reviewee_id\nuser-1\nuser-2\nuser-3\n",
      "reviewer-9",
    ).read();

    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: snapshot.reviewerId,
      reviewees: snapshot.reviewees,
      deadlineMs: 7 * ONE_DAY_MS,
    });
    expect(campaign.reviewees).toEqual(["user-1", "user-2", "user-3"]);

    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: snapshot.reviewerId,
      revieweeId: "user-1",
      decision: "approve",
    });
    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: snapshot.reviewerId,
      revieweeId: "user-2",
      decision: "revoke",
    });
    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: snapshot.reviewerId,
      revieweeId: "user-3",
      decision: "approve",
    });

    // Every reviewee decided (completion), so the close succeeds well before the 7-day deadline.
    const closed = await closeCampaign(deps, {
      accountId: account,
      campaignId: campaign.id,
    });
    expect(closed.unresolved).toEqual([]);

    // 1 open + 3 decisions + 1 close = 5 chain entries, every one hash-linked and verifying —
    // the real `AuditChainStore.verify`, no substitute algebra.
    const entries = await chain.load(account);
    expect(entries).toHaveLength(5);
    const verification = await chain.verify(account);
    expect(verification.valid).toBe(true);
  });

  test("deadline: an undecided campaign closes past its window with unresolved flagged, never approved", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-1",
      reviewees: ["user-a", "user-b"],
      deadlineMs: ONE_DAY_MS,
    });
    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: "reviewer-1",
      revieweeId: "user-a",
      decision: "approve",
    });
    // user-b never decides.

    // Too early: neither complete nor due — refused, never a partial/forced close.
    await expect(
      closeCampaign(deps, { accountId: account, campaignId: campaign.id }),
    ).rejects.toThrow(ConflictError);

    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    const closed = await closeCampaign(deps, {
      accountId: account,
      campaignId: campaign.id,
    });
    expect(closed.unresolved).toEqual(["user-b"]);
    clock = T0; // restore the shared module-level clock for later tests
  });

  test("a decision after close is refused, never silently appended", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-2",
      reviewees: ["user-x"],
      deadlineMs: ONE_DAY_MS,
    });
    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    await closeCampaign(deps, { accountId: account, campaignId: campaign.id });
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: campaign.id,
        actorId: "reviewer-2",
        revieweeId: "user-x",
        decision: "approve",
      }),
    ).rejects.toThrow(ConflictError);
    clock = T0;
  });

  test("a reviewee outside the frozen roster is refused", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-3",
      reviewees: ["user-y"],
      deadlineMs: ONE_DAY_MS,
    });
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: campaign.id,
        actorId: "reviewer-3",
        revieweeId: "not-on-roster",
        decision: "approve",
      }),
    ).rejects.toThrow(ValidationError);
  });

  test("a substring of a roster entry is refused, never treated as a roster match", async () => {
    // Guards against the roster check degrading to substring matching (e.g. a driver that hands
    // back the jsonb column as a JSON string instead of a parsed array) — "user" must never be
    // accepted just because "user-1" is on the roster.
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-5",
      reviewees: ["user-1"],
      deadlineMs: ONE_DAY_MS,
    });
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: campaign.id,
        actorId: "reviewer-5",
        revieweeId: "user",
        decision: "approve",
      }),
    ).rejects.toThrow(ValidationError);
  });

  test("openCampaign refuses a reviewee list that contains the reviewer", async () => {
    const account = randomUUID();
    await expect(
      openCampaign(deps, {
        accountId: account,
        reviewerId: "reviewer-owner",
        reviewees: ["reviewer-owner", "user-other"],
        deadlineMs: ONE_DAY_MS,
      }),
    ).rejects.toThrow(ValidationError);
  });

  test("recordDecision refuses anyone other than the assigned reviewer and refuses self-review", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-owner",
      reviewees: ["user-other"],
      deadlineMs: ONE_DAY_MS,
    });

    // Different actor cannot record a decision for this campaign.
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: campaign.id,
        actorId: "impostor-user",
        revieweeId: "user-other",
        decision: "approve",
      }),
    ).rejects.toThrow(AuthzError);

    // Assigned reviewer cannot record a decision about themselves even on a pre-existing
    // campaign row whose reviewee list already includes the reviewer.
    const legacyCampaignId = randomUUID();
    await tp.asTenant(account, (tx) =>
      tx.query(
        `INSERT INTO access_review_campaign
           (id, account_id, reviewer_id, reviewees, opened_at, deadline_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
        [
          legacyCampaignId,
          account,
          "reviewer-owner",
          JSON.stringify(["reviewer-owner", "user-other"]),
          T0.toISOString(),
          new Date(T0.getTime() + ONE_DAY_MS).toISOString(),
        ],
      ),
    );
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: legacyCampaignId,
        actorId: "reviewer-owner",
        revieweeId: "reviewer-owner",
        decision: "approve",
      }),
    ).rejects.toThrow(AuthzError);

    // Neither refused call appended to the chain (only campaign.opened is present).
    expect(await chain.load(account)).toHaveLength(1);

    // Assigned reviewer deciding for another reviewee succeeds.
    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: "reviewer-owner",
      revieweeId: "user-other",
      decision: "approve",
    });
    expect(await chain.load(account)).toHaveLength(2);
  });

  test("the schedule.ts tasks run open + close end-to-end over a real JobQueue", async () => {
    const account = randomUUID();
    const queue = createInMemoryQueue([
      defineCampaignOpenTask(deps),
      defineCampaignCloseTask(deps),
    ]);
    await queue.enqueue(CAMPAIGN_OPEN_TASK, {
      accountId: account,
      reviewerId: "reviewer-4",
      reviewees: ["user-z"],
      deadlineMs: ONE_DAY_MS,
    });
    const opened = await tp.query<{ id: string; closed_at: string | null }>(
      `SELECT id, closed_at FROM access_review_campaign WHERE account_id = $1`,
      [account],
    );
    expect(opened).toHaveLength(1);
    expect(opened[0]?.closed_at).toBeNull();

    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    await queue.enqueue(CAMPAIGN_CLOSE_TASK, {
      accountId: account,
      campaignId: opened[0]?.id,
    });
    const after = await tp.query<{ closed_at: string | null }>(
      `SELECT closed_at FROM access_review_campaign WHERE id = $1`,
      [opened[0]?.id],
    );
    expect(after[0]?.closed_at).not.toBeNull();
    clock = T0;
  });

  test("migration RLS mirrors buildTenantPolicySql with the closed_at column-scoped grant", () => {
    for (const line of buildTenantPolicySql("access_review_campaign").split(
      "\n",
    )) {
      if (line.startsWith("GRANT ")) continue; // the grant is narrowed below.
      expect(migrationSql).toContain(line);
    }
    expect(migrationSql).toContain(
      "GRANT SELECT, INSERT, UPDATE (closed_at) ON access_review_campaign TO app;",
    );
  });

  test("app role cannot reopen a closed campaign or rewrite closed_at via direct SQL", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-lock",
      reviewees: ["user-1"],
      deadlineMs: ONE_DAY_MS,
    });

    // Direct SQL setting closed_at = NULL on an open campaign is rejected.
    await expect(
      tp.asTenant(account, (tx) =>
        tx.query(
          `UPDATE access_review_campaign SET closed_at = NULL WHERE id = $1`,
          [campaign.id],
        ),
      ),
    ).rejects.toThrow(/closed_at must be set/);

    await recordDecision(deps, {
      accountId: account,
      campaignId: campaign.id,
      actorId: "reviewer-lock",
      revieweeId: "user-1",
      decision: "approve",
    });
    await closeCampaign(deps, { accountId: account, campaignId: campaign.id });

    // Direct SQL as the app role attempting to reopen (closed_at = NULL) is rejected.
    await expect(
      tp.asTenant(account, (tx) =>
        tx.query(
          `UPDATE access_review_campaign SET closed_at = NULL WHERE id = $1`,
          [campaign.id],
        ),
      ),
    ).rejects.toThrow(/cannot be modified or reopened/);

    // Direct SQL as the app role attempting to rewrite closed_at to another timestamp is rejected.
    await expect(
      tp.asTenant(account, (tx) =>
        tx.query(
          `UPDATE access_review_campaign SET closed_at = '2099-01-01T00:00:00Z' WHERE id = $1`,
          [campaign.id],
        ),
      ),
    ).rejects.toThrow(/cannot be modified or reopened/);

    // Campaign stays closed: recording another decision still conflicts.
    await expect(
      recordDecision(deps, {
        accountId: account,
        campaignId: campaign.id,
        actorId: "reviewer-lock",
        revieweeId: "user-1",
        decision: "revoke",
      }),
    ).rejects.toThrow(ConflictError);
  });

  test("0002 rollback removes trigger and function cleanly, and re-applying restores the lock", async () => {
    const isolated = await newTestPg();
    try {
      const m1 = await Bun.file(
        new URL(
          "./migrations/0001_access_review_campaign.sql",
          import.meta.url,
        ),
      ).text();
      const m2 = await Bun.file(
        new URL(
          "./migrations/0002_access_review_campaign_immutable_close.sql",
          import.meta.url,
        ),
      ).text();
      const down2 = await Bun.file(
        new URL(
          "./migrations-rollback/0002_access_review_campaign_immutable_close.down.sql",
          import.meta.url,
        ),
      ).text();
      await isolated.exec(m1);
      await isolated.exec(m2);

      // Admin backfill on a newly added column succeeds on a closed row, while protected columns remain locked.
      const cid = randomUUID();
      const acct = randomUUID();
      await isolated.query(
        `INSERT INTO access_review_campaign
           (id, account_id, reviewer_id, reviewees, opened_at, deadline_at, closed_at)
         VALUES ($1, $2, 'rev-1', '["u1"]'::jsonb, $3, $4, $5)`,
        [
          cid,
          acct,
          "2026-07-01T00:00:00Z",
          "2026-07-02T00:00:00Z",
          "2026-07-01T12:00:00Z",
        ],
      );
      await isolated.exec(
        `ALTER TABLE access_review_campaign ADD COLUMN ticket_ref text`,
      );
      await isolated.query(
        `UPDATE access_review_campaign SET ticket_ref = 'AUD-9' WHERE id = $1`,
        [cid],
      );
      const [backfilled] = await isolated.query<{ ticket_ref: string | null }>(
        `SELECT ticket_ref FROM access_review_campaign WHERE id = $1`,
        [cid],
      );
      expect(backfilled?.ticket_ref).toBe("AUD-9");
      await expect(
        isolated.query(
          `UPDATE access_review_campaign SET reviewer_id = 'rev-2' WHERE id = $1`,
          [cid],
        ),
      ).rejects.toThrow(/cannot be modified or reopened/);

      // Record both migrations in a schema_version ledger using the real kernel checksums,
      // then verify .down.sql deletes migration 2's row so a runner pass re-applies it cleanly.
      const { createHash } = await import("node:crypto");
      const sha = (s: string) => createHash("sha256").update(s).digest("hex");
      await isolated.exec(`
        CREATE TABLE schema_version (
          version integer PRIMARY KEY,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await isolated.query(
        `INSERT INTO schema_version (version, checksum) VALUES (1, $1), (2, $2)`,
        [sha(m1), sha(m2)],
      );

      const triggersBefore = await isolated.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger WHERE tgname = 'access_review_campaign_no_reopen' AND NOT tgisinternal`,
      );
      expect(triggersBefore).toHaveLength(1);

      await isolated.exec(down2);
      const triggersAfter = await isolated.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger WHERE tgname = 'access_review_campaign_no_reopen' AND NOT tgisinternal`,
      );
      const funcsAfter = await isolated.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE proname = 'access_review_campaign_lock_closed_at'`,
      );
      const ledgerAfterDown = await isolated.query<{ version: number }>(
        `SELECT version FROM schema_version ORDER BY version`,
      );
      expect(triggersAfter).toHaveLength(0);
      expect(funcsAfter).toHaveLength(0);
      expect(ledgerAfterDown).toEqual([{ version: 1 }]);

      // Re-apply forward migration and re-insert ledger row (simulating runner pass).
      await isolated.exec(m2);
      await isolated.query(
        `INSERT INTO schema_version (version, checksum) VALUES (2, $1)`,
        [sha(m2)],
      );
      const triggersRestored = await isolated.query<{ tgname: string }>(
        `SELECT tgname FROM pg_trigger WHERE tgname = 'access_review_campaign_no_reopen' AND NOT tgisinternal`,
      );
      expect(triggersRestored).toHaveLength(1);
    } finally {
      await isolated.close();
    }
  });

  test("concurrent closeCampaign and recordDecision are serialized so no decision lands after close", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-race",
      reviewees: ["user-1", "user-2"],
      deadlineMs: ONE_DAY_MS,
    });

    // Inject an artificial async delay inside chain.append to widen any race window.
    const slowDeps: CampaignDeps = {
      ...deps,
      chain: {
        load: (acct) => chain.load(acct),
        async append(acct, payload) {
          await new Promise((r) => setTimeout(r, 25));
          return chain.append(acct, payload);
        },
      },
    };

    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    try {
      const [closeResult, decisionResult] = await Promise.allSettled([
        closeCampaign(slowDeps, {
          accountId: account,
          campaignId: campaign.id,
        }),
        recordDecision(slowDeps, {
          accountId: account,
          campaignId: campaign.id,
          actorId: "reviewer-race",
          revieweeId: "user-1",
          decision: "approve",
        }),
      ]);

      expect(closeResult.status).toBe("fulfilled");
      expect(decisionResult.status).toBe("rejected");

      const entries = await chain.load(account);
      const closeIdx = entries.findIndex(
        (e) => (e.payload as { kind?: string }).kind === CAMPAIGN_CLOSED_RECORD,
      );
      expect(closeIdx).toBeGreaterThan(-1);
      const afterClose = entries
        .slice(closeIdx + 1)
        .filter(
          (e) =>
            (e.payload as { kind?: string }).kind === CAMPAIGN_DECISION_RECORD,
        );
      expect(afterClose).toHaveLength(0);
    } finally {
      clock = T0;
    }
  });

  test("two servers racing closeCampaign write only one closing entry, and finishCampaignClose recovers a torn close", async () => {
    const account = randomUUID();
    const campaign = await openCampaign(deps, {
      accountId: account,
      reviewerId: "reviewer-multi",
      reviewees: ["user-1"],
      deadlineMs: ONE_DAY_MS,
    });

    // Two distinct Transactor objects simulate two servers with separate in-process locks.
    const serverA: CampaignDeps = {
      ...deps,
      db: { transaction: (fn) => tp.pg.transaction(fn) },
      chain: {
        load: (acct) => chain.load(acct),
        async append(acct, payload) {
          await new Promise((r) => setTimeout(r, 15));
          return chain.append(acct, payload);
        },
      },
    };
    const serverB: CampaignDeps = {
      ...deps,
      db: { transaction: (fn) => tp.pg.transaction(fn) },
      chain: {
        load: (acct) => chain.load(acct),
        async append(acct, payload) {
          await new Promise((r) => setTimeout(r, 15));
          return chain.append(acct, payload);
        },
      },
    };

    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    try {
      const results = await Promise.allSettled([
        closeCampaign(serverA, { accountId: account, campaignId: campaign.id }),
        closeCampaign(serverB, { accountId: account, campaignId: campaign.id }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ConflictError,
      );

      const entries = await chain.load(account);
      const closeRecords = entries.filter(
        (e) => (e.payload as { kind?: string }).kind === CAMPAIGN_CLOSED_RECORD,
      );
      expect(closeRecords).toHaveLength(1);
    } finally {
      clock = T0;
    }

    // Torn-close recovery via finishCampaignClose: Postgres stamped closed_at, then chain.append failed.
    const account2 = randomUUID();
    const torn = await openCampaign(deps, {
      accountId: account2,
      reviewerId: "reviewer-torn",
      reviewees: ["user-1"],
      deadlineMs: ONE_DAY_MS,
    });

    // recordDecision must NOT load the whole tenant chain.
    let decisionLoadCalls = 0;
    const spyingDeps: CampaignDeps = {
      ...deps,
      chain: {
        async load(acct) {
          decisionLoadCalls += 1;
          return chain.load(acct);
        },
        append: (acct, payload) => chain.append(acct, payload),
      },
    };
    await recordDecision(spyingDeps, {
      accountId: account2,
      campaignId: torn.id,
      actorId: "reviewer-torn",
      revieweeId: "user-1",
      decision: "approve",
    });
    expect(decisionLoadCalls).toBe(0);

    // Calling finishCampaignClose on an open campaign is refused.
    await expect(
      finishCampaignClose(deps, { accountId: account2, campaignId: torn.id }),
    ).rejects.toThrow(ConflictError);

    clock = new Date(T0.getTime() + ONE_DAY_MS + 1);
    try {
      const failingAppendDeps: CampaignDeps = {
        ...deps,
        chain: {
          load: (acct) => chain.load(acct),
          async append() {
            throw new Error("WORM store unavailable");
          },
        },
      };
      await expect(
        closeCampaign(failingAppendDeps, {
          accountId: account2,
          campaignId: torn.id,
        }),
      ).rejects.toThrow(/WORM store unavailable/);

      // Postgres closed_at is stamped, so closeCampaign refuses (naming finishCampaignClose) and recordDecision refuses.
      await expect(
        closeCampaign(deps, { accountId: account2, campaignId: torn.id }),
      ).rejects.toThrow(/finishCampaignClose/);
      await expect(
        recordDecision(deps, {
          accountId: account2,
          campaignId: torn.id,
          actorId: "reviewer-torn",
          revieweeId: "user-1",
          decision: "revoke",
        }),
      ).rejects.toThrow(ConflictError);

      // finishCampaignClose writes the missing closing entry using DB closed_at and matching "completed" wording.
      const finished = await finishCampaignClose(deps, {
        accountId: account2,
        campaignId: torn.id,
      });
      expect(finished.unresolved).toEqual([]);
      expect(finished.closedAt.toISOString()).toBe(clock.toISOString());

      // Calling finishCampaignClose again is idempotent and never appends a second closing entry.
      const finishedAgain = await finishCampaignClose(deps, {
        accountId: account2,
        campaignId: torn.id,
      });
      expect(finishedAgain.closedAt.toISOString()).toBe(clock.toISOString());

      const entries = await chain.load(account2);
      const closeRecords = entries.filter(
        (e) => (e.payload as { kind?: string }).kind === CAMPAIGN_CLOSED_RECORD,
      );
      expect(closeRecords).toHaveLength(1);
      expect(
        (closeRecords[0]?.payload as { reason?: string } | undefined)?.reason,
      ).toBe("completed");
    } finally {
      clock = T0;
    }
  });
});
