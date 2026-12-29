import { Button, CodeBlock, StatusChip, Terminal } from "@/components";
import { DoorsWithWeight } from "@/components/doors-with-weight";
import { HeroField } from "@/components/hero-field";
import { ProofChips } from "@/components/proof-chips";
import { MODULES, modulesByBundle, PERSONA_BUNDLE_IDS } from "@/lib/catalog";

import styles from "./dual-door-hero.module.css";

// Dual-door hero with two layers: compliance comes first (the lead door, accent identity),
// production the umbrella (the SECONDARY door into the five module families). Server component —
// the doors are real links, no interactivity. Replaces the compliance-only <Hero> on `/`.

// Build facts for the production door chip — computed, never hand-typed, so they can't drift from
// the catalog (no invented numbers; every figure is a real build fact). The whole-catalog
// "everything" composition is not a family, so it is not counted.
const BUNDLE_COUNT = PERSONA_BUNDLE_IDS.length;
const MODULE_COUNT = MODULES.length;

export function DualDoorHero() {
  return (
    <section className={`cs-section ${styles.heroShell}`} data-flush="">
      {/* Ambient depth-fog lattice field — additive layer BEHIND the content; the h1/LCP contract
          below is untouched. */}
      <HeroField />
      <DoorsWithWeight />
      <div className="cs-container">
        <span className="cs-eyebrow">
          Open source, Apache-2.0 — two ways in
        </span>
        <h1 className="cs-display" style={{ marginTop: "var(--cs-space-5)" }}>
          Audit evidence and production-hard code from commit one.
        </h1>
        <p
          className="cs-lede"
          style={{ marginTop: "var(--cs-space-5)", maxWidth: "60ch" }}
        >
          Fail-closed Postgres RLS, S3 Object-Lock WORM, and an append-only
          audit chain sit on the same base as token metering, on-device
          inference, and signed provenance. Pick the door that fits — the base
          underneath is the same. Every package is free and{" "}
          <a href="https://github.com/GridWork-dev/caisson">on GitHub</a>.
        </p>

        {/* Two doors: Compliance leads (accent), production is the secondary umbrella door.
            data-doors/data-door: hooks for the Doors With Weight enhancer — interruptible springs
            attach post-idle on hover-capable devices; HTML unchanged. */}
        <div className={styles.doors} data-doors="">
          <div className={styles.door} data-lead data-door="">
            <span className={styles.kicker}>Building something regulated?</span>
            <StatusChip
              className={styles.chip}
              tone="accent"
              dot
              label={`Compliance · ${modulesByBundle("compliance").length} modules`}
            />
            <p className={styles.claim}>
              Fail-closed RLS, WORM evidence storage, an append-only audit
              chain, per-tenant field encryption, and an evidence-pack generator
              you run — the technical controls an audit checks for, mapped to
              SOC 2, HIPAA, ISO 27001, NIST 800-53, PCI DSS, and GDPR, with an
              ISO 27001 Statement-of-Applicability export. Never a certification
              we claim.
            </p>
            <div className={styles.cta}>
              {/* hard: the Door Morph rides a cross-DOCUMENT view transition — next/link soft navs
                  never fire it. The Speculation Rules hover-prerender makes the hard nav instant. */}
              <Button href="/compliance" variant="primary" hard>
                Open the Compliance module family
              </Button>
            </div>
          </div>

          <div className={styles.door} data-door="">
            <span className={styles.kicker}>Building for production?</span>
            <StatusChip
              className={styles.chip}
              tone="muted"
              dot
              label={`${BUNDLE_COUNT} module families · ${MODULE_COUNT} modules`}
            />
            <p className={styles.claim}>
              Five composable module families on one base: token metering and
              spend caps, on-device inference behind a privacy egress gate, a
              governed-agent kernel, and cryptographic provenance. Compose what
              you need — never a fork.
            </p>
            <div className={styles.cta}>
              <Button href="/#bundles" variant="ghost">
                Explore the five module families
              </Button>
            </div>
          </div>
        </div>

        {/* Supporting honest artifact: the real cross-tenant denial + the install line — the denial
            carries the claim, no diagram standing in for behaviour. The CLI package is published on
            the public npm registry, so the chip states "ready" at success tone. Both terminals are
            framed, so the two cards carry matching elevation; the install column fills to the psql
            terminal's height with a proof-chip row. */}
        <div className={styles.artifact}>
          <Terminal
            label="psql — cross-tenant read"
            status={<StatusChip tone="accent" dot label="denied" />}
          >
            <span className="cs-tok-muted">
              -- tenant context was never set
            </span>
            {
              "\n$ SELECT count(*) FROM invoices;\n\n count\n-------\n     0\n(1 row)"
            }
          </Terminal>
          <div className={styles.artifactRight}>
            <CodeBlock
              frame
              label="install"
              status={<StatusChip tone="success" dot label="ready" />}
              code={
                <>
                  <span className="cs-tok-muted">$</span> bunx --package{" "}
                  <span className="cs-tok-accent">@caisson-sh/cli</span>{" "}
                  create-caisson
                </>
              }
            />
            {/* A filled proof panel absorbs the height difference with the taller psql terminal, so
                the install column reads as a deliberate block instead of one stretched, near-empty
                terminal frame. */}
            <div className={styles.artifactProof}>
              <ProofChips
                items={["Apache-2.0 base", "Postgres + RLS", "No phone-home"]}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
