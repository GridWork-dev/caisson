// src/emitter.ts — the thin, ENGINE-NEUTRAL multi-harness emitter. Renders ONE typed Caisson schema
// (agent-kernel `Artifact`s + lifecycle hook bindings) into per-harness config bundles: `.claude/`
// for Claude Code (agents + `skills/<name>/SKILL.md` directory skills + rules, plus `hooks.json`, a
// Caisson manifest for your own runner that Claude Code does not read), the universal
// `.agents/skills/<name>/SKILL.md` cross-tool skills surface (agentskills.io standard;
// byte-identical SKILL.md to the Claude copy), a single aggregated `AGENTS.md` — the universal
// multi-tool BASE layer Codex, Cursor, Devin, Zed, Gemini CLI, and the Copilot coding agent all
// read natively — per-artifact `.cursor/rules/*.mdc` for Cursor, Devin Desktop (`.devin/rules/`,
// mirrored to the `.windsurf/rules/` legacy path), GitHub Copilot
// (`.github/copilot-instructions.md` + per-artifact `.github/instructions/`), and Cline
// (`.clinerules/`). The binding contract VERIFY re-asks: Claude Code is ONE emit target among
// several — no harness is the substrate; the same schema fans out to every harness shape. The
// emitter NEVER runs an LLM, imports a vendor SDK, or reads a credential — it is a pure render plus
// a guarded write.
//
// The source format has an optional `activation`/`paths` pair on `RuleArtifact` and `SkillArtifact`
// (absent ⇒ `always`, today's behavior). A target that cannot represent the source's activation
// intent (a path scope, a manual-only trigger) pushes a specific `EmittedBundle.warnings[]`
// entry, except in the two aggregate files (AGENTS.md and copilot-instructions.md), which list
// the artifact without its scope and without a warning. Rendering the WARNINGS is done in
// `renderHarnessBundles` (the orchestrator) so each per-target render helper below stays a small
// pure function of its inputs.
//
// Two responsibilities, deliberately split:
//   `renderHarnessBundles` — a PURE, deterministic transform (no clock/randomness/env/fs). Its
//     byte-stable output is pinned by the `__golden__/emit/` tree and reproduced exactly.
//   `writeBundle`          — the GUARDED egress to disk. Two threats this gate closes:
//     (1) path traversal escaping the emit target dir — every bundle-relative path is rejected if it
//         is absolute, carries a null byte, or contains a `..` segment, and the `path.resolve`d
//         destination MUST sit under the resolved target root (`startsWith(root + sep)`); and
//     (2) a credential leaking into an emitted bundle — every file's content is scanned and the whole
//         emit is REFUSED (fail-closed, nothing written) if a secret shape is found. The refusal
//         message carries only the file path + the detector LABEL, never the matched secret span.
//
// The secret scan is intentionally a self-contained refusal guard, NOT a cross-import of
// `@caisson-sh/local-store`'s `scrubForEgress`: that primitive REDACTS before a cloud embed, whereas the
// emitter must FAIL LOUDLY so the adopter fixes the authored source rather than ship a silently-mangled
// config — and an emitter has no business depending on the sqlite memory store for one predicate. The
// detected shapes mirror that guard's contract (industry-standard credential shapes).
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import type {
  AgentArtifact,
  Artifact,
  RuleArtifact,
  SkillArtifact,
} from "@caisson-sh/agent-kernel";
import { looksLikeSecret } from "@caisson-sh/kernel";

/** A lifecycle hook binding: a `${phase}:${act}` point handled by a named artifact in the bundle. */
export interface EmitHookBinding {
  readonly on: string;
  readonly use: string;
}

/** The ONE typed schema the multi-harness emitter renders (the engine-neutral source of truth). */
export interface EmitInput {
  readonly artifacts: readonly Artifact[];
  readonly hooks: readonly EmitHookBinding[];
  /**
   * Trust gate for a skill's `scripts` (executable content). Omitted / `false` ⇒ scripts are WITHHELD
   * (one fidelity warning per script-carrying skill, never a silent drop); `true` ⇒ they emit under
   * `<skill-dir>/scripts/`. `references`/`assets` are inert bundled content and always emit regardless.
   * The edition composer sets this from artifact ORIGIN (`index.ts`): the curated Caisson default set is
   * trusted (always `true`); a caller-supplied override is untrusted (honors the caller's opt-in).
   */
  readonly allowScripts?: boolean;
}

/** One emitted file: a bundle-relative POSIX path and its byte-stable text content. */
export interface EmittedFile {
  readonly path: string;
  readonly content: string;
}

/** The full multi-harness bundle: every emitted file (matched against the committed golden tree),
 * plus every fidelity warning a target raised when it could not represent the source's activation
 * intent — never a silent degrade. Empty when every target fully represents every artifact. */
export interface EmittedBundle {
  readonly files: readonly EmittedFile[];
  readonly warnings: readonly string[];
}

/** A write-path security failure — a path escape or a credential leak refused before any disk write. */
export class EmitSecurityError extends Error {
  readonly code: "path-escape" | "secret-leak" | "duplicate-path";
  constructor(code: EmitSecurityError["code"], message: string) {
    super(message);
    this.name = "EmitSecurityError";
    this.code = code;
  }
}

// ── Pure render helpers (each datum rendered once per harness; shared inputs guarantee the bytes agree
// across harnesses and the output round-trips the agent-kernel schema). ─────────────────────────────

/**
 * Render a free-text value as a YAML scalar that CANNOT break out of its mapping value. A value that
 * is already a safe plain scalar renders verbatim (keeps the golden bytes byte-stable); anything that
 * could alter frontmatter structure — a newline, a `---`/`tools:` injection, a `": "`, a leading
 * indicator, or a control char — renders as a double-quoted scalar with backslash/quote/control
 * escaping. This is what makes the emitted `tools:` allowlist UN-SUPPRESSIBLE by authored field
 * content (round-3 SECURITY): no description or list item can truncate the frontmatter and erase it.
 * `name`/`trigger`/`severity` are schema-bounded (slug / enum) so they always render plain; free text
 * is not, so the emitter must never trust it into a bare interpolation.
 */
function yamlScalar(value: string): string {
  const hasControlChar = [...value].some((ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  const safePlain =
    value.length > 0 &&
    value === value.trim() &&
    !hasControlChar &&
    !/^[-?:,[\]{}#&*!|>'"%@`]/.test(value) &&
    !value.includes(": ") &&
    !value.endsWith(":") &&
    !value.includes(" #");
  if (safePlain) return value;
  let escaped = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch === "\\") escaped += "\\\\";
    else if (ch === '"') escaped += '\\"';
    else if (ch === "\n") escaped += "\\n";
    else if (ch === "\r") escaped += "\\r";
    else if (ch === "\t") escaped += "\\t";
    else if (code < 0x20 || code === 0x7f)
      escaped += `\\x${code.toString(16).padStart(2, "0")}`;
    else escaped += ch;
  }
  return `"${escaped}"`;
}

/** YAML block-sequence: each item on its own `  - <item>` line (no trailing newline). */
function yamlList(items: readonly string[]): string {
  return items.map((item) => `  - ${yamlScalar(item)}`).join("\n");
}

/** Ordered list `1. … 2. … 3. …` (no trailing newline). */
function numberedSteps(steps: readonly string[]): string {
  return steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
}

/** Shared prose body for a "rule-like" per-artifact file — every target that renders one file per
 * artifact (Cursor, Devin/Windsurf, GitHub Copilot per-instruction, Cline) shares this exact wording,
 * authored once so the cross-target bytes agree. */
function artifactBody(a: Artifact): string {
  switch (a.kind) {
    case "agent":
      return `# ${a.name} (agent)\n\n${a.description}\n\n- Capabilities: ${a.capabilities.join(", ")}\n- Tools: ${a.tools.join(", ")}\n- When to invoke: ${a.whenToInvoke}\n`;
    case "skill":
      return `# ${a.name} (skill)\n\n${a.description}\n\n${numberedSteps(a.steps)}\n`;
    case "rule":
      return `# ${a.name} (rule, ${a.severity})\n\n${a.description}\n`;
    default: {
      const _exhaustive: never = a;
      throw new Error(`unknown artifact kind: ${String(_exhaustive)}`);
    }
  }
}

/**
 * A rule/skill's effective activation for the newer targets (Devin/Windsurf, GitHub Copilot, Cline)
 * — these have no legacy default to preserve, so an absent `activation` resolves to `always`
 * (unconditionally included, matching the pre-existing Codex `AGENTS.md`/Claude-rule behavior).
 * Agents are deliberately NOT rendered into these targets (see `renderHarnessBundles`): they carry
 * no activation field, and none of these tools has a sub-agent concept — only rule/skill activation
 * is representable here.
 */
function resolveActivation(a: RuleArtifact | SkillArtifact): {
  readonly mode: "always" | "paths" | "manual";
  readonly paths: readonly string[];
} {
  const mode = a.activation ?? "always";
  return { mode, paths: mode === "paths" ? (a.paths ?? []) : [] };
}

/**
 * The bundled files a skill ships into ONE SKILL.md directory root (`.claude/skills/<name>` or the
 * universal `.agents/skills/<name>`): `references` + `assets` unconditionally, `scripts` only when
 * `allowScripts`. Each lands under its category subdir (`<root>/references|assets|scripts/<file.path>`);
 * every emitted file rides the existing `writeBundle` gate (path-escape + secret scan) unchanged.
 */
function skillBundle(
  s: SkillArtifact,
  dirRoot: string,
  allowScripts: boolean,
): EmittedFile[] {
  const out: EmittedFile[] = [];
  for (const f of s.references ?? []) {
    out.push({ path: `${dirRoot}/references/${f.path}`, content: f.content });
  }
  for (const f of s.assets ?? []) {
    out.push({ path: `${dirRoot}/assets/${f.path}`, content: f.content });
  }
  if (allowScripts) {
    for (const f of s.scripts ?? []) {
      out.push({ path: `${dirRoot}/scripts/${f.path}`, content: f.content });
    }
  }
  return out;
}

// ── Claude Code: one file per artifact under `.claude/{agents,skills,rules}/` + a hooks manifest. ───

const CLAUDE_TOOL_NAMES = new Map([
  ["read", "Read"],
  ["grep", "Grep"],
  ["glob", "Glob"],
  ["write", "Write"],
  ["edit", "Edit"],
  ["bash", "Bash"],
]);

function claudeAgent(a: AgentArtifact): string {
  return `---
name: ${a.name}
description: ${yamlScalar(a.description)}
capabilities:
${yamlList(a.capabilities)}
tools:
${yamlList(a.tools.map((tool) => CLAUDE_TOOL_NAMES.get(tool) ?? tool))}
---

${a.description}

When to invoke: ${a.whenToInvoke}
`;
}

/**
 * Render a skill as an agentskills.io SKILL.md (frontmatter + body). Emitted BYTE-IDENTICALLY at
 * both `.claude/skills/<name>/SKILL.md` and the universal `.agents/skills/<name>/SKILL.md` — the
 * twin-path precedent Devin/Windsurf already set. The optional spec fields (license, compatibility,
 * allowed-tools, metadata) render only when present, right after `description`; the `allowed-tools`
 * bare-token array joins to the spec's space-separated string, and every value goes through
 * `yamlScalar` so no authored content can break out of the frontmatter. Frontmatter is spec-pure:
 * `trigger` is NOT emitted — agentskills.io has no such field; trigger intent still reaches
 * consumers via the AGENTS.md aggregate and the artifact itself.
 */
function skillMarkdown(s: SkillArtifact): string {
  let optional = "";
  if (s.license !== undefined) {
    optional += `license: ${yamlScalar(s.license)}\n`;
  }
  if (s.compatibility !== undefined) {
    optional += `compatibility: ${yamlScalar(s.compatibility)}\n`;
  }
  if (s.allowedTools !== undefined) {
    optional += `allowed-tools: ${yamlScalar(s.allowedTools.join(" "))}\n`;
  }
  if (s.metadata !== undefined) {
    optional += "metadata:\n";
    for (const [key, value] of Object.entries(s.metadata)) {
      optional += `  ${JSON.stringify(key)}: ${JSON.stringify(value)}\n`;
    }
  }
  return `---
name: ${s.name}
description: ${yamlScalar(s.description)}
${optional}---

${s.description}

Steps:
${numberedSteps(s.steps)}
`;
}

function claudeRule(r: RuleArtifact): string {
  return `---
name: ${r.name}
description: ${yamlScalar(r.description)}
severity: ${r.severity}
---

${r.description}
`;
}

function claudeHooks(hooks: readonly EmitHookBinding[]): string {
  const manifest = {
    version: 1,
    hooks: hooks.map((h) => ({ on: h.on, use: h.use })),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** Shared "one aggregated file" section renderer — agent → skill → rule, each section only when
 * non-empty — reused by both `codexAgents` (AGENTS.md) and `copilotInstructionsFile` (the GitHub
 * Copilot repo-wide file) so the two aggregate targets agree on structure byte-for-byte. */
function aggregatedSections(
  agents: readonly AgentArtifact[],
  skills: readonly SkillArtifact[],
  rules: readonly RuleArtifact[],
): string {
  let out = "";
  if (agents.length > 0) {
    out += "\n## Agents\n";
    for (const a of agents) {
      out += `\n### ${a.name}\n\n${a.description}\n\n- Capabilities: ${a.capabilities.join(", ")}\n- Tools: ${a.tools.join(", ")}\n- When to invoke: ${a.whenToInvoke}\n`;
    }
  }
  if (skills.length > 0) {
    out += "\n## Skills\n";
    for (const s of skills) {
      out += `\n### ${s.name}\n\n${s.description}\n\n${numberedSteps(s.steps)}\n`;
    }
  }
  if (rules.length > 0) {
    out += "\n## Rules\n";
    for (const r of rules) {
      out += `\n### ${r.name} (${r.severity})\n\n${r.description}\n`;
    }
  }
  return out;
}

// ── AGENTS.md: ONE aggregated file — the universal multi-tool BASE layer (Codex, Cursor, Devin,
// Zed, Gemini CLI, and the Copilot coding agent all read AGENTS.md natively). `codexAgents` stays
// the private render-function name (API-safe); the emitted content and path are unchanged.
function codexAgents(
  agents: readonly AgentArtifact[],
  skills: readonly SkillArtifact[],
  rules: readonly RuleArtifact[],
): string {
  return (
    "# AGENTS\n\nGenerated by @caisson-sh/agent-dev from one typed Caisson schema (Codex harness).\n" +
    aggregatedSections(agents, skills, rules)
  );
}

// ── Cursor: one MDC project rule per artifact under `.cursor/rules/`, deriving
// `alwaysApply`/`globs` from the rule/skill `activation`/`paths` fields (fixes the shipped degrade
// where cursorRule hardcoded `alwaysApply: true`). All three activation states are representable in
// Cursor's own convention (Always/Auto-Attached/Manual), so this target never warns. An artifact
// that omits `activation` entirely keeps its PRE-EXISTING default so already-authored content is
// byte-unaffected: a rule defaulted to always-applied, a skill/agent defaulted to opt-in
// (`alwaysApply: false`, no globs).
// ────────

function cursorActivation(
  legacyDefaultAlwaysApply: boolean,
  activation: "always" | "paths" | "manual" | undefined,
  paths: readonly string[] | undefined,
): { readonly alwaysApply: boolean; readonly globs?: readonly string[] } {
  if (activation === "paths") return { alwaysApply: false, globs: paths ?? [] };
  if (activation === "manual") return { alwaysApply: false };
  if (activation === "always") return { alwaysApply: true };
  return { alwaysApply: legacyDefaultAlwaysApply };
}

function cursorFrontmatter(
  description: string,
  act: { readonly alwaysApply: boolean; readonly globs?: readonly string[] },
): string {
  const globsLine =
    act.globs !== undefined ? `\nglobs:\n${yamlList(act.globs)}` : "";
  return `description: ${yamlScalar(description)}\nalwaysApply: ${act.alwaysApply}${globsLine}`;
}

function cursorAgent(a: AgentArtifact): string {
  // No activation field on AgentArtifact — preserves the pre-existing opt-in default verbatim.
  return `---
${cursorFrontmatter(a.description, { alwaysApply: false })}
---

${artifactBody(a)}`;
}

function cursorSkill(s: SkillArtifact): string {
  const act = cursorActivation(false, s.activation, s.paths);
  return `---
${cursorFrontmatter(s.description, act)}
---

${artifactBody(s)}`;
}

function cursorRule(r: RuleArtifact): string {
  const act = cursorActivation(true, r.activation, r.paths);
  return `---
${cursorFrontmatter(r.description, act)}
---

${artifactBody(r)}`;
}

// ── Devin Desktop (+ legacy Windsurf fallback): one rule file per rule/skill, mirrored
// byte-identically under both `.devin/rules/` and `.windsurf/rules/` (Cognition's June 2026
// rebrand — the legacy path is kept so either installed base picks it up). All three activation
// states map onto Devin/Windsurf's native `trigger` enum, so this target never warns.
// ───────────────

function devinContent(a: RuleArtifact | SkillArtifact): string {
  const { mode, paths } = resolveActivation(a);
  const trigger =
    mode === "paths" ? "glob" : mode === "manual" ? "manual" : "always_on";
  const globsBlock = trigger === "glob" ? `\nglobs:\n${yamlList(paths)}` : "";
  return `---
trigger: ${trigger}${globsBlock}
---

${artifactBody(a)}`;
}

// ── GitHub Copilot: a repo-wide aggregate (`.github/copilot-instructions.md`, the same agent →
// skill → rule aggregation as AGENTS.md) plus one path-scoped instructions file per rule/skill.
// `applyTo` derives from `paths`; an artifact with no path scope still emits (applyTo: "**",
// repo-wide) but the caller (`renderHarnessBundles`) records a fidelity warning, since an unscoped
// Copilot instructions file is a real behavior difference worth flagging, not a silent degrade.
// ──────────────────────────────────────────────────────────────────────────────────────────

function copilotInstructionsFile(
  agents: readonly AgentArtifact[],
  skills: readonly SkillArtifact[],
  rules: readonly RuleArtifact[],
): string {
  return (
    "# Copilot instructions\n\nGenerated by @caisson-sh/agent-dev from one typed Caisson schema (GitHub Copilot harness).\n" +
    aggregatedSections(agents, skills, rules)
  );
}

function copilotInstructionFile(
  a: RuleArtifact | SkillArtifact,
  applyTo: string,
): string {
  return `---
applyTo: ${yamlScalar(applyTo)}
---

${artifactBody(a)}`;
}

// ── Cline: one rule file per rule/skill under `.clinerules/`, with an OPTIONAL `paths` frontmatter
// block — Cline has no file-level "manual" convention, so a `manual`-activated artifact is emitted
// as always-active with a fidelity warning (the caller records it) rather than silently dropping
// the author's intent. ────────────────────────────────────────────────────────────────────

function clineContent(a: RuleArtifact | SkillArtifact): string {
  const { mode, paths } = resolveActivation(a);
  const frontmatter =
    mode === "paths" ? `---\npaths:\n${yamlList(paths)}\n---\n\n` : "";
  return `${frontmatter}${artifactBody(a)}`;
}

/** This emitter does not write Claude Code's own scoping fields yet (`paths` on a rule, `paths` or
 * `disable-model-invocation` on a skill), so the scope is lost — `paths` or `manual` on either
 * always pushes a fidelity warning (never a silent degrade). */
function warnIfUnrepresentedByClaudeCode(
  warnings: string[],
  a: RuleArtifact | SkillArtifact,
): void {
  if (a.activation === "paths" || a.activation === "manual") {
    warnings.push(
      `Claude Code: ${a.kind} '${a.name}' uses '${a.activation}' activation, which .claude/${a.kind}s/ has no mechanism to represent — it always loads.`,
    );
  }
}

/**
 * Render one typed schema into the full multi-harness bundle. PURE + deterministic (no
 * fs/clock/env): the same artifacts fan out to `.claude/`, `AGENTS.md`, `.cursor/`, Devin/Windsurf,
 * GitHub Copilot, and Cline — proving no single harness is the substrate. The committed
 * `__golden__/emit/` tree freezes the bytes; `warnings[]` is populated in the SAME fixed
 * per-target, per-artifact order as the files so it stays deterministic and golden-pinnable.
 */
export function renderHarnessBundles(input: EmitInput): EmittedBundle {
  const agents = input.artifacts.filter(
    (a): a is AgentArtifact => a.kind === "agent",
  );
  const skills = input.artifacts.filter(
    (a): a is SkillArtifact => a.kind === "skill",
  );
  const rules = input.artifacts.filter(
    (a): a is RuleArtifact => a.kind === "rule",
  );
  // Rule/skill artifacts only — the four rule/instruction targets below (Devin/Windsurf, Copilot
  // per-artifact, Cline) have no sub-agent concept and agents carry no activation field to render.
  const scopable = input.artifacts.filter(
    (a): a is RuleArtifact | SkillArtifact => a.kind !== "agent",
  );

  const files: EmittedFile[] = [];
  const warnings: string[] = [];
  const allowScripts = input.allowScripts === true;

  // Claude Code — one file per artifact (input order), then the hooks manifest.
  for (const a of input.artifacts) {
    switch (a.kind) {
      case "agent":
        files.push({
          path: `.claude/agents/${a.name}.md`,
          content: claudeAgent(a),
        });
        break;
      case "skill":
        files.push({
          path: `.claude/skills/${a.name}/SKILL.md`,
          content: skillMarkdown(a),
        });
        files.push(...skillBundle(a, `.claude/skills/${a.name}`, allowScripts));
        warnIfUnrepresentedByClaudeCode(warnings, a);
        {
          // Executable content is trust-gated: withheld scripts are DISCLOSED once per skill (never
          // a silent drop), reusing the fidelity-warning channel. Pushed here (the one loop that
          // visits every skill once) so the `.agents` twin loop below does not duplicate it.
          const scriptCount = a.scripts?.length ?? 0;
          if (!allowScripts && scriptCount > 0) {
            warnings.push(
              `Skill '${a.name}' declares ${scriptCount} script(s) withheld from emission; pass allowScripts to include them.`,
            );
          }
        }
        break;
      case "rule":
        files.push({
          path: `.claude/rules/${a.name}.md`,
          content: claudeRule(a),
        });
        warnIfUnrepresentedByClaudeCode(warnings, a);
        break;
      default: {
        const _exhaustive: never = a;
        throw new Error(`unknown artifact kind: ${String(_exhaustive)}`);
      }
    }
  }
  files.push({ path: ".claude/hooks.json", content: claudeHooks(input.hooks) });

  // .agents/skills — the universal cross-tool SKILL.md home (agentskills.io standard: Codex's
  // current home, Cursor-compatible). A SKILLS-ONLY surface: rules/agents do not emit here. The
  // SKILL.md bytes are IDENTICAL to `.claude/skills/<name>/SKILL.md` (the twin-path precedent).
  // Like Claude Code, this surface has no mechanism for a skill's `activation` scope — a
  // `paths`/`manual` skill pushes a fidelity warning (never a silent degrade).
  for (const s of skills) {
    files.push({
      path: `.agents/skills/${s.name}/SKILL.md`,
      content: skillMarkdown(s),
    });
    files.push(...skillBundle(s, `.agents/skills/${s.name}`, allowScripts));
    if (s.activation === "paths" || s.activation === "manual") {
      warnings.push(
        `.agents (universal skills): skill '${s.name}' uses '${s.activation}' activation, which .agents/skills/ has no mechanism to represent — it always loads.`,
      );
    }
  }

  // AGENTS.md — the universal multi-tool base layer (one aggregated file).
  files.push({
    path: "AGENTS.md",
    content: codexAgents(agents, skills, rules),
  });

  // Cursor — one .mdc per artifact (input order); never warns (all 3 activation states representable).
  for (const a of input.artifacts) {
    let content: string;
    switch (a.kind) {
      case "agent":
        content = cursorAgent(a);
        break;
      case "skill":
        content = cursorSkill(a);
        break;
      case "rule":
        content = cursorRule(a);
        break;
      default: {
        const _exhaustive: never = a;
        throw new Error(`unknown artifact kind: ${String(_exhaustive)}`);
      }
    }
    files.push({ path: `.cursor/rules/${a.name}.mdc`, content });
  }

  // Devin Desktop + legacy Windsurf fallback — byte-identical content at both paths; never warns.
  for (const a of scopable) {
    const content = devinContent(a);
    files.push({ path: `.devin/rules/${a.name}.md`, content });
    files.push({ path: `.windsurf/rules/${a.name}.md`, content });
  }

  // GitHub Copilot — one repo-wide aggregate, then one path-scoped instructions file per artifact.
  files.push({
    path: ".github/copilot-instructions.md",
    content: copilotInstructionsFile(agents, skills, rules),
  });
  for (const a of scopable) {
    const { paths } = resolveActivation(a);
    const applyTo = paths.length > 0 ? paths.join(",") : "**";
    files.push({
      path: `.github/instructions/${a.name}.instructions.md`,
      content: copilotInstructionFile(a, applyTo),
    });
    if (paths.length === 0) {
      warnings.push(
        `GitHub Copilot: ${a.kind} '${a.name}' has no path scope declared; .github/instructions/${a.name}.instructions.md applies repo-wide (applyTo: "**").`,
      );
    }
  }

  // Cline — one rule file per artifact; `manual` activation has no file-level Cline equivalent.
  for (const a of scopable) {
    files.push({ path: `.clinerules/${a.name}.md`, content: clineContent(a) });
    if (resolveActivation(a).mode === "manual") {
      warnings.push(
        `Cline: ${a.kind} '${a.name}' uses 'manual' activation, which .clinerules/ cannot represent at file level; emitting as always-active.`,
      );
    }
  }

  return { files, warnings };
}

// ── Write-path security guards ─────────────────────────────────────────────────────────────────────

// What a credential looks like, and which names hold one, is known in one place: the scrub rules of
// @caisson-sh/kernel. This guard asks them, and on top refuses more than they do: a value of a secret name
// that the kernel would let through, such as a number, is refused unless it is listed here as harmless.

/** `true` when a value of this name is a secret. A tokenizer is not a token. */
function isSecretName(name: string): boolean {
  return looksLikeSecret(`${name.replace(/tokeniz/gi, "")}=x`);
}

const TOKEN_COUNTERS = new Set([
  "tokens",
  "token_count",
  "tokenCount",
  "token-count",
  "tokencount",
  "token_limit",
  "tokenLimit",
  "token-limit",
  "tokenlimit",
  "token_budget",
  "tokenBudget",
  "token-budget",
  "tokenbudget",
  "max_tokens",
  "maxTokens",
  "max-tokens",
  "maxtokens",
  "min_tokens",
  "minTokens",
  "min-tokens",
  "mintokens",
  "max_tokens_per_request",
  "maxTokensPerRequest",
  "max-tokens-per-request",
  "min_tokens_per_request",
  "minTokensPerRequest",
  "min-tokens-per-request",
  "max_output_tokens",
  "maxOutputTokens",
  "max_completion_tokens",
  "maxCompletionTokens",
  "max_new_tokens",
  "maxNewTokens",
  "tokens_per_minute",
  "tokensPerMinute",
  "prompt_tokens",
  "promptTokens",
  "completion_tokens",
  "completionTokens",
  "total_tokens",
  "totalTokens",
  "input_tokens",
  "inputTokens",
  "output_tokens",
  "outputTokens",
  "cached_tokens",
  "cachedTokens",
]);
const SCHEMA_TYPE = /^(?:array|boolean|integer|null|number|object|string)$/;
const SCHEMA_TEXT = new Set([
  "title",
  "description",
  "format",
  "pattern",
  "$comment",
]);
const SCHEMA_LENGTH = /^(?:minLength|maxLength)$/;
const PALETTE_KEY = /^tokens$/i;
const DESIGN_MAP = /^design[-_]?tokens$/i;
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

function detectTextSecret(text: string): string | undefined {
  // The text for the kernel, with the names of harmless assignments blanked out.
  let rest = "";
  let from = 0;
  const keys = /[A-Za-z0-9_-]+/g;
  const separator = /(?:[ \t]*=[ \t]*|[ \t]*:[ \t]+|(["'])[ \t]*:[ \t]*)/y;
  const count = /\d+(?:\.\d+)?(?=[ \t]*(?:[,;}\]\r\n]|$))/y;
  const placeholder =
    /(?:null|true|false|""|''|\[\])(?=[ \t]*(?:[,}\]\r\n]|$))/y;
  for (let match = keys.exec(text); match !== null; match = keys.exec(text)) {
    const key = match[0];
    separator.lastIndex = match.index + key.length;
    const assignment = separator.exec(text);
    if (assignment === null || !/\S/.test(text[separator.lastIndex] ?? ""))
      continue;
    if (isSecretName(key)) {
      count.lastIndex = placeholder.lastIndex = separator.lastIndex;
      const harmless =
        (TOKEN_COUNTERS.has(key) && count.test(text)) ||
        (assignment[1] !== undefined && placeholder.test(text));
      if (!harmless) return "secret-named assignment";
    } else if (!/tokeniz/i.test(key)) {
      continue;
    }
    rest += text.slice(from, match.index) + "x".repeat(key.length);
    from = match.index + key.length;
  }
  return looksLikeSecret(rest + text.slice(from))
    ? "credential shape"
    : undefined;
}

/** Inspect parsed fields without confusing an object's name with the shape of its value. */
function detectJsonSecret(value: unknown): string | undefined {
  const pending = [
    { value, key: "", parent: "", inherited: false, schema: false },
  ];
  while (pending.length > 0) {
    const { value: current, key, parent, inherited, schema } = pending.pop()!;
    const isDesignMap =
      DESIGN_MAP.test(key) &&
      current !== null &&
      typeof current === "object" &&
      !Array.isArray(current);
    const sensitive = inherited || (!isDesignMap && isSecretName(key));

    if (typeof current === "string") {
      const label = detectTextSecret(current);
      if (label !== undefined) return label;
      const blank = current.length === 0;
      const schemaType = key === "type" && SCHEMA_TYPE.test(current);
      const schemaText = schema && SCHEMA_TEXT.has(key);
      const schemaRef = key === "$ref" && current.startsWith("#/");
      const paletteColor =
        PALETTE_KEY.test(parent) &&
        !isSecretName(key) &&
        HEX_COLOR.test(current);
      const declaredEnvName =
        parent === "secrets" && key === "" && ENV_NAME.test(current);
      if (
        sensitive &&
        !blank &&
        !schemaType &&
        !schemaText &&
        !schemaRef &&
        !paletteColor &&
        !declaredEnvName
      ) {
        return "secret-named assignment";
      }
    } else if (typeof current === "number") {
      const count =
        !inherited && TOKEN_COUNTERS.has(key) && Number.isFinite(current);
      // Retain length constraints in schemas and in the existing password-policy config.
      const lengthConstraint =
        (schema || parent === "passwordPolicy") &&
        SCHEMA_LENGTH.test(key) &&
        Number.isSafeInteger(current) &&
        current >= 0;
      if (sensitive && !count && !lengthConstraint)
        return "secret-named assignment";
    } else if (Array.isArray(current)) {
      // Notebook lines or command arguments can split one credential across strings.
      const strings = current.filter((member) => typeof member === "string");
      if (strings.length > 1) {
        const label = detectTextSecret(strings.join(""));
        if (label !== undefined) return label;
      }
      for (const member of current) {
        pending.push({
          value: member,
          key: "",
          parent: key,
          inherited: sensitive,
          schema: false,
        });
      }
    } else if (current !== null && typeof current === "object") {
      const schemaType =
        "type" in current &&
        typeof current.type === "string" &&
        SCHEMA_TYPE.test(current.type);
      for (const [childKey, childValue] of Object.entries(current)) {
        const label = detectTextSecret(childKey);
        if (label !== undefined) return label;
        pending.push({
          value: childValue,
          key: childKey,
          parent: key,
          inherited: sensitive,
          schema: schemaType,
        });
      }
    }
  }
  return undefined;
}

const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]:]/g;

/** Every string of a JSON text, names too, one per line. */
function jsonStrings(text: string): string {
  return [...text.matchAll(JSON_TOKEN)]
    .filter(([token]) => token.startsWith('"'))
    .map(([token]) => JSON.parse(token) as string)
    .join("\n");
}

/** Inspect member names in the original JSON. Parsing alone discards earlier values of duplicate keys. */
function hasDuplicateJsonKey(text: string): boolean {
  const scopes: (Set<string> | null)[] = [];
  let quoted = "";
  for (const [token] of text.matchAll(JSON_TOKEN)) {
    if (token === "{") {
      scopes.push(new Set<string>());
    } else if (token === "[") {
      scopes.push(null);
    } else if (token === "}" || token === "]") {
      scopes.pop();
    } else if (token === ":") {
      const keys = scopes.at(-1)!;
      const key = JSON.parse(quoted) as string;
      if (keys.has(key)) return true;
      keys.add(key);
    } else {
      quoted = token;
    }
  }
  return false;
}

/** Return a detector label, never the matched secret. Invalid JSON uses the plain text scanner. */
function detectSecret(text: string): string | undefined {
  const start = text.trimStart()[0];
  if (start !== "{" && start !== "[") return detectTextSecret(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return detectTextSecret(text);
  }
  if (hasDuplicateJsonKey(text)) return "duplicate JSON key";
  // The header and the footer of a private key can sit in separate fields.
  return detectJsonSecret(parsed) ?? detectTextSecret(jsonStrings(text));
}

/** Reject an unsafe bundle-relative emit path before it is resolved against the target root. */
function assertSafeRelativePath(relPath: string): void {
  if (relPath.length === 0) {
    throw new EmitSecurityError("path-escape", "empty emit path");
  }
  if (relPath.includes("\0")) {
    throw new EmitSecurityError(
      "path-escape",
      `emit path contains a null byte: ${JSON.stringify(relPath)}`,
    );
  }
  if (isAbsolute(relPath)) {
    throw new EmitSecurityError(
      "path-escape",
      `emit path must be relative, not absolute: ${relPath}`,
    );
  }
  for (const segment of relPath.split(/[\\/]+/)) {
    if (segment === "..") {
      throw new EmitSecurityError(
        "path-escape",
        `emit path may not contain a ".." segment: ${relPath}`,
      );
    }
  }
}

/** Reject links and non-directory ancestors, including a linked target root. */
function assertSafeDestination(root: string, dest: string): void {
  for (let current = dest; ; current = dirname(current)) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat && (current === dest ? !stat.isFile() : !stat.isDirectory())) {
      throw new EmitSecurityError(
        "path-escape",
        `emit path must use regular files and directories: ${current}`,
      );
    }
    if (current === root) return;
  }
}

/**
 * Write a rendered bundle under `targetRoot`, FAIL-CLOSED: every file is validated (path safety +
 * secret scan + no duplicate destination) BEFORE any write, so a single offending file aborts the
 * whole emit with nothing written. Returns the absolute paths written, in bundle order.
 */
export function writeBundle(
  targetRoot: string,
  bundle: EmittedBundle,
): readonly string[] {
  const root = resolve(targetRoot);
  const planned: { readonly dest: string; readonly content: string }[] = [];
  const seen = new Set<string>();

  // Pass 1 — check every destination without creating or changing files.
  for (const file of bundle.files) {
    assertSafeRelativePath(file.path);
    const dest = resolve(root, file.path);
    if (
      dest === root ||
      !dest.startsWith(root.endsWith(sep) ? root : root + sep)
    ) {
      throw new EmitSecurityError(
        "path-escape",
        `emit path escapes the target root: ${file.path}`,
      );
    }
    if (seen.has(dest)) {
      throw new EmitSecurityError(
        "duplicate-path",
        `two artifacts map to the same emit path: ${file.path}`,
      );
    }
    seen.add(dest);
    const label = detectSecret(file.content);
    if (label !== undefined) {
      // Path + detector label only — the matched secret span is NEVER echoed.
      throw new EmitSecurityError(
        "secret-leak",
        `refusing to emit ${file.path}: content matches a ${label}`,
      );
    }
    assertSafeDestination(root, dest);
    planned.push({ dest, content: file.content });
  }

  // Pass 2 — all files validated; write the tree.
  const written: string[] = [];
  for (const { dest, content } of planned) {
    assertSafeDestination(root, dest);
    mkdirSync(dirname(dest), { recursive: true });
    assertSafeDestination(root, dest);
    const fd = openSync(
      dest,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_TRUNC |
        constants.O_NOFOLLOW,
    );
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    written.push(dest);
  }
  return written;
}
