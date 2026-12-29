import { CodeBlock, StatusChip } from "@/components";

import styles from "./demo.module.css";
import type { DemoExcerpt } from "./types";

// Read-only source excerpts: real files from the append-only, secret-scanned manifest, rendered
// verbatim with CodeBlock and never executed. Server-rendered, no client script. The files are
// stacked, not tabbed, because the list can change and per-id CSS rules could not follow it; each
// frame scrolls on its own.

export function ExcerptsSection({
  excerpts,
}: {
  excerpts: readonly DemoExcerpt[];
}) {
  // Empty state, shown when the manifest has no entries.
  if (excerpts.length === 0) {
    return (
      <p className={styles.emptyNote}>
        The open base is public and readable end to end — generate a project
        above to read it in full.
      </p>
    );
  }

  return (
    <div className={styles.excerpts}>
      {excerpts.map((ex) => (
        <article key={ex.id} className={styles.excerpt}>
          <div className={styles.excerptHead}>
            <h3 className={styles.excerptTitle}>{ex.title}</h3>
            <code className={styles.excerptPath}>{ex.sourcePath}</code>
          </div>
          <CodeBlock
            frame
            label={ex.sourcePath}
            status={<StatusChip tone="muted" label="Apache-2.0" />}
            code={ex.content}
          />
        </article>
      ))}
    </div>
  );
}
