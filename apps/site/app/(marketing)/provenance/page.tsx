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

// Hero copy, member list, and FAQ read from the shared bundle content record (lib/bundle-pages.ts);
// the bespoke controls + how-it-ships sections below stay page-local.
const record = requireBundlePage("provenance");

export const metadata = buildMetadata({
  title: record.metaTitle,
  description: record.metaDescription,
  path: "/provenance",
});

const PAGE_URL = `${SITE_URL}/provenance`;

// Members that also have a depth page today (field-crypto, audit-worm) link out; signing-primitive
// has no depth page yet.
const MEMBER_DETAIL: ReadonlySet<string> = new Set([
  "field-crypto",
  "audit-worm",
]);

function MemberCard({
  id,
  label,
  oneLiner,
}: {
  id: string;
  label: string;
  oneLiner: string;
}) {
  const card = (
    <Card interactive={MEMBER_DETAIL.has(id)}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "var(--cs-space-3)",
        }}
      >
        <Icon name={moduleMark(id)} size="lg" />
        <span className="cs-card-title">{label}</span>
      </div>
      <p className="cs-muted" style={{ marginTop: "var(--cs-space-3)" }}>
        {oneLiner}
      </p>
    </Card>
  );
  return MEMBER_DETAIL.has(id) ? (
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

// Each primitive ships with a live, one-line artifact.
const CONTROLS: readonly {
  icon: IconName;
  title: string;
  body: string;
  proof: string;
}[] = [
  {
    icon: "key",
    title: "Detached signing",
    body: "Sign an evidence bundle or an audit root with a detached Ed25519 signature and an RFC-3161 timestamp. The signature travels with the artifact; a verifier checks it with your public key alone, the private key never leaves your side of the boundary.",
    proof:
      "bunx @caisson-sh/verify-pack ./pack.json  →  PASS — signed evidence pack verified",
  },
  {
    icon: "audit-chain",
    title: "Append-only audit chain",
    body: "Each audit row commits SHA-256 over the previous hash plus its own payload. Changing an old row breaks every link after it, and verify() names the first broken one.",
    proof: "await chain.verify(accountId)  →  { valid: true, brokenAt: null }",
  },
  {
    icon: "worm",
    title: "WORM evidence storage",
    body: "Evidence buckets ship with S3 Object Lock in GOVERNANCE mode and a default retention, with a typed, recorded escalation to COMPLIANCE mode when you choose it. Inside the window an object cannot be overwritten or deleted through any normal path, not by a bug, not by an ordinary operator. In GOVERNANCE mode only a principal holding the bypass-governance permission can remove it; COMPLIANCE mode removes that path too.",
    proof: "delete-object  →  AccessDenied: WORM-protected until 2033-06-27Z",
  },
  {
    icon: "field-crypto",
    title: "Per-tenant field encryption",
    body: "Sensitive columns are sealed with one data key per tenant, either derived from a master key with HKDF-SHA256 or random and wrapped by a KMS key. A leaked tenant key exposes one tenant. If you replace the master key, you must re-encrypt the old data first.",
    proof: "hkdf(masterKey, tenantId)  →  DEK·A cannot open DEK·B ciphertext",
  },
];

const FAQ = record.faq;

export default function ProvenancePage() {
  const heroArtifact = (
    <Terminal
      label="verify-pack, example"
      status={<StatusChip label="verified" tone="success" dot />}
    >
      {`$ bunx @caisson-sh/verify-pack ./pack.json\n`}
      <span className="cs-tok-muted">
        {`# signature, file list and audit rows, checked with the key you were given\n`}
      </span>
      <span className="cs-tok-success">
        {`PASS — signed evidence pack verified (9 files, 128 rows).`}
      </span>
    </Terminal>
  );

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd(
            softwareApplication({
              name: "Caisson Provenance",
              description: record.metaDescription,
              url: PAGE_URL,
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
              { name: "Provenance", path: "/provenance" },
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
      <Hero
        eyebrow={record.hero.eyebrow}
        title={record.hero.title}
        lede={record.hero.lede}
        ctas={
          <>
            <Button
              href="/marketplace?view=bundle:provenance"
              variant="primary"
            >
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
              "Ed25519 · RFC-3161",
              "SHA-256 audit chain",
              "WORM evidence",
              "Per-tenant field crypto",
            ]}
            note="Own the source."
          />
        }
        artifact={heroArtifact}
      />

      {/* ===== What it composes ===== */}
      <Reveal>
        <Section
          title="What it composes"
          lede="Provenance is a group of three packages: signing-primitive (detached Ed25519 + RFC-3161 signing over evidence bundles and audit roots), audit-worm (the append-only SHA-256 audit chain plus the S3 Object-Lock WORM adapter), and field-crypto (per-tenant HKDF-SHA256 + AES-256-GCM field encryption). There is no package with that name: install the three directly. @caisson-sh/compliance also brings all three."
        />
      </Reveal>

      {/* ===== Media slot ===== */}
      <Section>
        <MediaCarousel
          slides={mediaSlides("bundle", "provenance")}
          label="Provenance module family media"
        />
      </Section>

      {/* ===== The three composed packages ===== */}
      <Reveal>
        <Section
          title="Three packages, one module family."
          lede="Each package works on its own, so you can take exactly the primitive you need."
        >
          <FeatureGrid cols={3}>
            {record.members.map((m) => (
              <MemberCard
                key={m.id}
                id={m.id}
                label={m.name}
                oneLiner={m.oneLiner}
              />
            ))}
          </FeatureGrid>
        </Section>
      </Reveal>

      {/* ===== The four controls (evidence cards) ===== */}
      <Reveal>
        <Section
          title="Four primitives, each with its proof."
          lede="No diagrams standing in for behaviour. The artifact carries the claim, a signature, a chain root, a denied delete, a refused cross-tenant decrypt."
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

      {/* ===== Who it's for ===== */}
      <Reveal>
        <Section
          title="Teams that have to prove a record, not just store it."
          lede="Teams where the question isn't 'do you have the data' but 'can you prove it wasn't changed', regulated records, legal holds, model-output audit trails, evidence you may have to defend years later. Provenance gives you a signature, a tamper-evident chain, and sealed-at-rest fields, so the proof travels with the artifact."
          band="tint"
        >
          <Card accent className="cs-elevate-md">
            <p
              style={{
                fontSize: "var(--cs-text-lg)",
                lineHeight: "var(--cs-leading-relaxed)",
                letterSpacing: "var(--cs-tracking-tight)",
                maxWidth: "60ch",
              }}
            >
              A record you can&rsquo;t prove is a record you can&rsquo;t defend.
              Provenance makes tamper-evidence a property of the storage layer,
              not a policy someone remembered to follow.
            </p>
          </Card>
        </Section>
      </Reveal>

      {/* ===== FAQ ===== */}
      <Reveal>
        <Section title="What an auditor asks first.">
          <Faq items={FAQ} style={{ marginTop: "var(--cs-space-8)" }} />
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

      {/* ===== How it ships ===== */}
      <Reveal>
        <Section
          title="Own the source, or take a single primitive."
          band="surface"
        >
          <Card accent className="cs-elevate-md">
            <p className="cs-muted" style={{ maxWidth: "60ch" }}>
              All three primitives, composed on the same shared base. Take a
              single primitive from the module catalog, or step up to
              Compliance, which composes Provenance plus fail-closed RLS, the
              evidence-pack generator, and the framework mappings.
            </p>
            <div className="cs-cta-row">
              <Button href="/marketplace?type=modules" variant="primary">
                Browse the modules
              </Button>
              <Button href="/compliance" variant="ghost">
                See Compliance
              </Button>
            </div>
          </Card>
        </Section>
      </Reveal>
    </>
  );
}
