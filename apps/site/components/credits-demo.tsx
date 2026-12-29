"use client";

// The credits module's `component` media slide: an `@caisson-sh/ui` balance tile
// (<MetricStat>/<MoneyCell>) and the append-only <LedgerList>, in integer credit units. The credits
// package ships no /ui component of its own, so this shows how a dashboard could present its data.
// The ledger is static sample data. Loaded via next/dynamic (ssr: false), like the other component
// slides.
import {
  type LedgerEntry,
  LedgerList,
  MetricStat,
  MoneyCell,
} from "@caisson-sh/ui/components";

import { MediaFrame } from "./media-frame";

// Newest-first, as <LedgerList> renders it; balance is the running total AFTER each entry, so the
// sequence is internally consistent: +5000 grant, then two metered spends.
const ENTRIES: readonly LedgerEntry[] = [
  {
    id: "le_3",
    timestamp: "2026-07-07T11:20:00Z",
    reason: "inference (gpt-5)",
    delta: -402,
    balance: 4502,
  },
  {
    id: "le_2",
    timestamp: "2026-07-06T16:02:00Z",
    reason: "inference (claude-opus-4)",
    delta: -96,
    balance: 4904,
  },
  {
    id: "le_1",
    timestamp: "2026-07-05T09:14:00Z",
    reason: "credit_pack purchase",
    delta: 5000,
    balance: 5000,
  },
];

export default function CreditsDemo() {
  return (
    <MediaFrame label="Credit ledger">
      <div
        style={{
          display: "grid",
          gap: "var(--cs-space-4)",
          padding: "var(--cs-space-6)",
        }}
      >
        <MetricStat
          label="Credit balance"
          value={<MoneyCell value={4502} unit="credits" />}
        />
        <LedgerList entries={ENTRIES} unit="credits" />
      </div>
    </MediaFrame>
  );
}
