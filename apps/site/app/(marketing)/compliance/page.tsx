import type { ReactNode } from "react";
import Link from "next/link";

import {
  Button,
  Card,
  CredentialStrip,
  Faq,
  FeatureGrid,
  Hero,
  Icon,
  Reveal,
  Section,
  StatusChip,
  Terminal,
  type IconName,
} from "@/components";
import { TrialPath } from "@/components/trial-path";
import { MediaCarousel } from "@/components/media-carousel";
import { mediaSlides } from "@/lib/media-manifest";
import { requireBundlePage } from "@/lib/bundle-pages";
import { buildMetadata, SITE_URL } from "@/lib/metadata";
import {
  breadcrumb,
  faqPage,
  serializeJsonLd,
  softwareApplication,
} from "@/lib/jsonld";
import { moduleMark } from "@/lib/marks";
import { hasModulePage } from "@/lib/module-pages";

// Hero copy, member list, and FAQ read from the shared bundle content record (lib/bundle-pages.ts),
// the SOT this page shares with the marketplace pop-out. Bespoke sections below (the controls,
// honesty boundary, terminals) stay page-local — page-unique, not pop-out-reused.
const record = requireBundlePage("compliance");

export const metadata = buildMetadata({
  title: record.metaTitle,
  description: record.metaDescription,
  path: "/compliance",
});

// Three base packages have no mark in `lib/marks.ts`, so a small local map fills in their icons.
// Every other member resolves via `moduleMark`.
const BASE_MEMBER_ICON: Record<string, IconName> = {
  kernel: "caisson",
  "tenancy-rls": "rls",
  migrate: "database",
};

// The bundle's real composed packages — read from the shared bundle content record, linking to a
// member's module depth page when one exists.
const MEMBER_MODULES = record.members;

function MemberModuleCard({
  id,
  name,
  oneLiner,
}: {
  id: string;
  name: string;
  oneLiner: string;
}) {
  // Linkable is gated on the depth page actually existing — a Link to a missing one 404s.
  const linkable = hasModulePage(id);
  const icon = BASE_MEMBER_ICON[id] ?? moduleMark(id);
  const card = (
    <Card interactive={linkable}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--cs-space-3)",
        }}
      >
        <Icon name={icon} size="lg" />
        <span className="cs-card-title">{name}</span>
      </div>
      <p className="cs-muted" style={{ marginTop: "var(--cs-space-3)" }}>
        {oneLiner}
      </p>
    </Card>
  );
  return linkable ? (
    <Link
      href={`/marketplace/modules/${id}`}
      style={{ textDecoration: "none", color: "inherit" }}
    >
      {card}
    </Link>
  ) : (
    card
  );
}

// Each control ships with a live, one-line artifact and the
// framework clause it satisfies. Caisson generates this evidence; it never asserts certification.
const CONTROLS: readonly {
  icon: IconName;
  title: string;
  body: string;
  tags: readonly string[];
  proof: string;
}[] = [
  {
    icon: "rls",
    title: "Fail-closed RLS",
    body: "Every tenant table enables AND forces row-level security, so the policy binds the owner too, no privileged path around it. A query that never set the tenant context returns nothing, not everything.",
    tags: ["SOC 2 CC6.1", "HIPAA §164.312(a)(1)"],
    proof:
      "SELECT count(*) FROM invoices;  →  0  (app.current_account is not set)",
  },
  {
    icon: "worm",
    title: "WORM evidence storage",
    body: "Evidence buckets ship with S3 Object Lock in GOVERNANCE mode and a default retention, with a typed, recorded escalation to COMPLIANCE mode when you choose it. Inside the window an object cannot be overwritten or deleted through any normal path, not by a bug, not by an ordinary operator. In GOVERNANCE mode only a principal holding the bypass-governance permission can remove it; COMPLIANCE mode removes that path too.",
    tags: ["HIPAA §164.312(c)(1)", "SOC 2 CC7.2"],
    proof: "delete-object  →  AccessDenied: WORM-protected until 2033-06-27Z",
  },
  {
    icon: "audit-chain",
    title: "Append-only audit chain",
    body: "Each audit row commits SHA-256 over the previous hash plus its own payload. Changing an old row breaks every link after it, and verify() names the first broken one.",
    tags: ["HIPAA §164.312(b)", "SOC 2 CC7.2"],
    proof: "await chain.verify(accountId)  →  { valid: true, brokenAt: null }",
  },
  {
    icon: "field-crypto",
    title: "Per-tenant field encryption",
    body: "Sensitive columns are sealed with one data key per tenant, either derived from a master key with HKDF-SHA256 or random and wrapped by a KMS key. A leaked tenant key exposes one tenant. If you replace the master key, you must re-encrypt the old data first.",
    tags: ["HIPAA §164.312(a)(2)(iv)"],
    proof: "hkdf(masterKey, tenantId)  →  DEK·A cannot open DEK·B ciphertext",
  },
  {
    icon: "evidence-pack",
    title: "Evidence-pack generator",
    body: "Takes the facts you read from your database and bucket, maps them to named controls and writes one archive. The pack is only as true as the facts you pass in.",
    tags: ["SOC 2 · HIPAA mapping"],
    proof:
      "evidence pack: manifest.json · auditor-summary.txt · one file per control",
  },
];

// Visible FAQ (rendered below) — the same items feed the FAQPage JSON-LD; read from the record.
const FAQ = record.faq;

// The gallery viewer for this bundle: its live demo, docs, and members in one place.
const GALLERY_HREF = "/marketplace?view=bundle:compliance";

export default function CompliancePage() {
  const heroArtifact: ReactNode = (
    <Terminal
      label="psql, tenant isolation"
      status={<StatusChip label="no rows" tone="muted" dot />}
    >
      {`$ psql -c "select count(*) from invoices"\n`}
      {` count\n`}
      {`-------\n`}
      {`     0\n`}
      <span className="cs-tok-muted">{`-- app.current_account is not set\n`}</span>
      <span className="cs-tok-accent">fail-closed by default.</span>
    </Terminal>
  );

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(
            softwareApplication({
              name: "Caisson Compliance",
              description: record.metaDescription,
              url: `${SITE_URL}/compliance`,
            }),
          ),
        }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(
            breadcrumb([
              { name: "Home", path: "/" },
              { name: "Compliance", path: "/compliance" },
            ]),
          ),
        }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(faqPage([...FAQ])),
        }}
      />

      {/* ===== Hero ===== */}
      {/* data-vt-hero: Door Morph landing pad, the home compliance door chip morphs into this
          hero's eyebrow; global.css assigns the view-transition-name. */}
      <div data-vt-hero="door-compliance">
        <Hero
          eyebrow={record.hero.eyebrow}
          title={record.hero.title}
          lede={record.hero.lede}
          ctas={
            <>
              <Button href={GALLERY_HREF} variant="primary">
                Run the live demo
              </Button>
              <Button href="/docs" variant="ghost">
                Read the docs
              </Button>
            </>
          }
          credentials={
            <CredentialStrip
              items={[
                "SOC 2 CC6.1",
                "HIPAA §164.312",
                "PCI DSS · GDPR crosswalks",
                "WORM evidence",
                "Append-only audit",
              ]}
              note="Caisson generates the evidence, the certification is your auditor's call, not ours."
            />
          }
          artifact={heroArtifact}
        />
      </div>

      {/* ===== What it composes ===== */}
      <Reveal>
        <Section
          title="What it composes"
          lede="The Compliance module family's core has ten direct @caisson-sh/* dependencies: kernel, tenancy-rls, field-crypto, audit-worm, migrate, alerting, retention-runner, compliance-core, frameworks-pack, and signing-primitive. compliance-core and frameworks-pack both depend on and re-export oscal-spine, the shared package that owns OSCAL assessment, catalog, XML, ISO 27001 SoA, and pinned NIST SP 800-53 surfaces. The module family also includes three standalone compliance modules beside that runtime graph: access-review, risk-register, and trust-page."
        />
      </Reveal>

      {/* ===== Media slot ===== */}
      <Section>
        <MediaCarousel
          slides={mediaSlides("bundle", "compliance")}
          label="Compliance module family media"
        />
      </Section>

      {/* ===== The fourteen member packages ===== */}
      <Reveal>
        <Section
          title="Fourteen packages, one module family."
          lede="Ten direct dependencies plus their shared OSCAL spine form the runtime graph. Three further standalone compliance modules round it out."
        >
          <FeatureGrid cols={3}>
            {MEMBER_MODULES.map((m) => (
              <MemberModuleCard key={m.id} {...m} />
            ))}
          </FeatureGrid>
        </Section>
      </Reveal>

      {/* ===== Who it's for ===== */}
      <Reveal>
        <Section
          title="Teams that need the controls before the first customer, not after."
          lede="Teams building regulated SaaS (HIPAA, SOC 2, or both) who need the technical access and integrity controls in place before the first customer shares a row, not added later. Retrofitting RLS, WORM, and an audit chain into a live multi-tenant database is a migration with customer data on the line; wiring them in on day one is a schema decision."
          band="tint"
        >
          <Card accent className="cs-elevate-md">
            <p style={{ maxWidth: "60ch" }}>
              Once tenants share rows in production, isolation becomes a
              backfill you cannot fully trust. As a default, it is just how the
              schema is built.
            </p>
          </Card>
        </Section>
      </Reveal>

      {/* ===== The five controls (evidence cards) ===== */}
      <Reveal>
        <Section
          title="Five technical controls, each with its proof."
          lede="No diagrams standing in for behaviour. The artifact carries the claim, and each control names the framework clause it satisfies."
        >
          <div className="cs-grid" style={{ marginTop: "var(--cs-space-8)" }}>
            {CONTROLS.map((c, i) => (
              <Reveal key={c.title} delay={i * 60}>
                <Card>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "var(--cs-space-3)",
                    }}
                  >
                    <Icon name={c.icon} size="lg" />
                    <span className="cs-card-title">{c.title}</span>
                  </div>
                  <p
                    className="cs-muted"
                    style={{ marginTop: "var(--cs-space-3)" }}
                  >
                    {c.body}
                  </p>
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "var(--cs-space-2)",
                      marginTop: "var(--cs-space-4)",
                    }}
                  >
                    {c.tags.map((t) => (
                      <span key={t} className="cs-tag">
                        {t}
                      </span>
                    ))}
                  </div>
                  <code
                    className="mono"
                    style={{
                      display: "block",
                      marginTop: "var(--cs-space-4)",
                      paddingTop: "var(--cs-space-4)",
                      borderTop: "1px solid var(--cs-border)",
                      fontSize: "var(--cs-text-xs)",
                      color: "var(--cs-fg-muted)",
                    }}
                  >
                    {c.proof}
                  </code>
                </Card>
              </Reveal>
            ))}
          </div>
        </Section>
      </Reveal>

      {/* ===== Honesty boundary: technical vs administrative ===== */}
      <Reveal>
        <Section
          title="Caisson ships the controls. Your auditor signs the certificate."
          lede="Caisson ships the technical controls SOC 2 CC6.x / CC7.2 and HIPAA §164.312 require, and generates the dated evidence bundle mapped to those named controls. It does not (and cannot) make you certified: the administrative controls (HR, vendor management, incident response) and the audit engagement itself stay with you and your auditor."
          band="surface"
        >
          <FeatureGrid cols={2}>
            <Card>
              <div className="cs-status">
                <StatusChip
                  label="Caisson ships this"
                  tone="success"
                  icon="check"
                  dot
                />
              </div>
              <ul
                className="cs-muted"
                style={{
                  marginTop: "var(--cs-space-4)",
                  paddingLeft: "var(--cs-space-5)",
                  lineHeight: "var(--cs-leading-relaxed)",
                }}
              >
                <li>The technical access and integrity controls, in code.</li>
                <li>
                  A dated evidence pack mapped to named SOC 2 / HIPAA controls.
                </li>
                <li>A tamper-evident audit chain you can replay and export.</li>
              </ul>
            </Card>
            <Card>
              <div className="cs-status">
                <StatusChip
                  label="You own this"
                  tone="muted"
                  icon="scale"
                  dot
                />
              </div>
              <ul
                className="cs-muted"
                style={{
                  marginTop: "var(--cs-space-4)",
                  paddingLeft: "var(--cs-space-5)",
                  lineHeight: "var(--cs-leading-relaxed)",
                }}
              >
                <li>
                  Administrative controls, HR, vendor management, incident
                  response.
                </li>
                <li>The audit engagement and the certification itself.</li>
                <li>
                  The scope decision: Caisson ships the controls CC6.x / CC7.2
                  require, not a compliance verdict.
                </li>
              </ul>
            </Card>
          </FeatureGrid>
          <p
            className="cs-muted"
            style={{ marginTop: "var(--cs-space-6)", maxWidth: "72ch" }}
          >
            Why the ownership line matters: evidence you cannot check yourself
            is a promise, not proof. The audit chain is hash-linked and its last
            hash is kept in write-once storage outside your database. A signed
            pack can be checked with your public key, without trusting the tool
            that made it.
          </p>
        </Section>
      </Reveal>

      {/* ===== How it's proven: the real CI conformance gate + precise scope ===== */}
      <Reveal>
        <Section
          title="The evidence format is schema-checked in CI, on every push."
          lede="Not a claim you take on trust: every push runs an OSCAL conformance gate. The evidence pack is exported to NIST OSCAL v1.2.2 and round-tripped JSON → XML → schema-validate against the published OSCAL schema, so a malformed or drifted export fails the build before it ships."
          band="tint"
        >
          <Card>
            <div className="cs-status">
              <StatusChip
                label="oscal-conformance · required check"
                tone="success"
                icon="check"
                dot
              />
            </div>
            <code
              className="mono"
              style={{
                display: "block",
                marginTop: "var(--cs-space-4)",
                fontSize: "var(--cs-text-xs)",
                color: "var(--cs-fg-muted)",
              }}
            >
              oscal-cli validate soc2-evidence.xml → SAR + POA&amp;M · v1.2.2 ·
              schema OK
            </code>
            <p
              className="cs-muted"
              style={{ marginTop: "var(--cs-space-4)", maxWidth: "72ch" }}
            >
              Precise scope: this gate proves the evidence pack conforms to the
              NIST OSCAL schema (structure and well-formedness) so the export is
              machine-readable by any tool that speaks OSCAL. It is a self-run
              conformance check on Caisson&rsquo;s own export format, not a
              third-party assessment. No external body assesses or certifies
              Caisson or your deployment; that engagement stays with your
              auditor.
            </p>
          </Card>
        </Section>
      </Reveal>

      {/* ===== FAQ (visible + JSON-LD) ===== */}
      <Reveal>
        <Section title="What a security review asks first.">
          <Faq items={FAQ} style={{ marginTop: "var(--cs-space-8)" }} />
        </Section>
      </Reveal>

      {/* ===== How it ships ===== */}
      <Reveal>
        <Section title="How it ships." band="tint">
          <Card accent className="cs-elevate-md">
            <p className="cs-muted" style={{ maxWidth: "60ch" }}>
              bunx --package @caisson-sh/cli create-caisson writes a small
              starter project with the modules you choose as npm dependencies.
              You add the migrations, the RLS policies and the evidence
              collectors yourself; compliance-core ships six collectors you can
              call. The pack format includes an OSCAL v1.2.2 export (canonical
              JSON plus an XML conversion path) alongside Ed25519 and RFC-3161
              signing. <code className="mono">AuditChainStore.verify</code>{" "}
              walks the chain and names the first broken entry.
            </p>
            <div className="cs-cta-row">
              <Button href={GALLERY_HREF} variant="primary">
                Run the live demo
              </Button>
              <Button href="/marketplace" variant="ghost">
                See the full lineup
              </Button>
            </div>
          </Card>
        </Section>
      </Reveal>

      {/* ===== Try it ===== */}
      <Reveal>
        <Section
          title="Try it on a small project."
          lede="Create a project with one command and run it on your own stack."
        >
          <div style={{ marginTop: "var(--cs-space-6)" }}>
            <TrialPath />
          </div>
        </Section>
      </Reveal>

      {/* ===== Get started ===== */}
      <Section title="Start fail-closed.">
        <div style={{ maxWidth: "36rem", marginTop: "var(--cs-space-6)" }}>
          <Terminal
            label="shell"
            status={<StatusChip label="ready" tone="success" dot />}
          >
            {`$ bunx --package @caisson-sh/cli create-caisson\n`}
            {`$ cd my-app && bun install\n`}
          </Terminal>
        </div>
        <div className="cs-cta-row" style={{ marginTop: "var(--cs-space-6)" }}>
          <Button href={GALLERY_HREF} variant="primary">
            Run the live demo
          </Button>
          <Button href="/docs" variant="ghost">
            Read the docs
          </Button>
        </div>
      </Section>
    </>
  );
}
