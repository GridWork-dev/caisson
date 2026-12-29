// The shortest way to try the packages: the create-caisson generator and the Railway, Fly and Vercel
// deploy templates it writes. Shown on the module-family pages and inside their pop-outs.
//
// Three steps to a first run. Every command is real: `bunx --package @caisson-sh/cli
// create-caisson` starts the generator, and Railway, Fly and Vercel are the three deploy file sets
// it can write (packages/cli/src/__golden__/generated-fileset-deploy-*.json).
//
// Server-safe (no client hooks) so it renders in the server bundle pages AND the "use client"
// pop-out dialogs unchanged.
import { Button, CodeBlock, Icon } from "@/components";

const SCAFFOLD_CODE = `$ bunx --package @caisson-sh/cli create-caisson
$ cd my-app
$ bun install
# ready to run — deploy from the Railway, Fly, or Vercel template`;

export interface TrialPathProps {
  /** Compact form for the module/module-family pop-out dialogs (tighter, no code block). */
  compact?: boolean;
}

/** The trial-path strip: scaffold the shared base and deploy it on your own stack.
 *  `compact` renders the dialog-sized form; the default renders the full page form. */
export function TrialPath({ compact = false }: TrialPathProps) {
  if (compact) {
    return (
      <div
        style={{
          border: "1px solid var(--cs-border)",
          borderRadius: "var(--cs-radius-md)",
          padding: "var(--cs-space-4)",
          display: "grid",
          gap: "var(--cs-space-2)",
        }}
      >
        <div className="cs-status" style={{ fontSize: "var(--cs-text-sm)" }}>
          <Icon name="terminal" />
          Try it on a small project
        </div>
        <p
          className="cs-muted"
          style={{
            margin: 0,
            fontSize: "var(--cs-text-xs)",
            lineHeight: "var(--cs-leading-snug)",
          }}
        >
          Create a project with{" "}
          <code className="mono">
            bunx --package @caisson-sh/cli create-caisson
          </code>
          , then deploy from the Railway, Fly, or Vercel template the generator
          emits — running on your own stack, with source you own.
        </p>
        <Button
          href="/docs/cli/create-caisson"
          variant="ghost"
          style={{ justifySelf: "start" }}
        >
          How the generator works &rarr;
        </Button>
      </div>
    );
  }

  return (
    <div
      style={{ display: "grid", gap: "var(--cs-space-5)", maxWidth: "44rem" }}
    >
      <p className="cs-muted" style={{ maxWidth: "60ch" }}>
        Does it fit the stack you already run? Create a project with one command
        and deploy it from the template the generator writes for your host. The
        source is yours from the first line.
      </p>
      <CodeBlock frame label="scaffold and deploy" code={SCAFFOLD_CODE} />
      <div className="cs-cta-row">
        <Button href="/docs/cli/create-caisson" variant="primary">
          How the generator works
        </Button>
      </div>
    </div>
  );
}
