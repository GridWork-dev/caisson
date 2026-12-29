// Emitter write-path security tests. The golden test (golden.test.ts) pins the byte-stable render;
// THIS suite exercises the two threats the `security` tag fires on: path traversal escaping the
// emit target dir, and a credential leaking into an emitted bundle. The pure render is verified
// end-to-end through a real temp-dir write that must round-trip the bytes.
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemoryAuditLifecycleStore,
  parseArtifact,
  type Artifact,
} from "@caisson-sh/agent-kernel";
import { createAgentDevEdition } from "./index.ts";
import { EMIT_INPUT } from "./golden.ts";
import {
  type EmittedBundle,
  EmitSecurityError,
  renderHarnessBundles,
  writeBundle,
} from "./emitter.ts";

const tmpRoots: string[] = [];
function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "caisson-emit-"));
  tmpRoots.push(root);
  return root;
}
afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("renderHarnessBundles — engine-neutral fan-out", () => {
  test("renders every harness shape from one schema (no harness is the substrate)", () => {
    const bundle = renderHarnessBundles(EMIT_INPUT);
    const paths = bundle.files.map((f) => f.path).sort();
    expect(paths).toEqual(
      [
        ".claude/agents/code-reviewer.md",
        ".claude/hooks.json",
        ".claude/rules/no-any-in-prod.md",
        ".claude/skills/guided-execution/SKILL.md",
        ".claude/skills/guided-execution/references/checklist.md",
        ".claude/skills/guided-execution/assets/flow.txt",
        ".claude/skills/guided-execution/scripts/run.sh",
        ".agents/skills/guided-execution/SKILL.md",
        ".agents/skills/guided-execution/references/checklist.md",
        ".agents/skills/guided-execution/assets/flow.txt",
        ".agents/skills/guided-execution/scripts/run.sh",
        ".cursor/rules/code-reviewer.mdc",
        ".cursor/rules/guided-execution.mdc",
        ".cursor/rules/no-any-in-prod.mdc",
        "AGENTS.md",
        ".devin/rules/guided-execution.md",
        ".devin/rules/no-any-in-prod.md",
        ".windsurf/rules/guided-execution.md",
        ".windsurf/rules/no-any-in-prod.md",
        ".github/copilot-instructions.md",
        ".github/instructions/guided-execution.instructions.md",
        ".github/instructions/no-any-in-prod.instructions.md",
        ".clinerules/guided-execution.md",
        ".clinerules/no-any-in-prod.md",
      ].sort(),
    );
  });

  test("writeBundle round-trips the rendered bytes under the target root", () => {
    const root = freshRoot();
    const bundle = renderHarnessBundles(EMIT_INPUT);
    const written = writeBundle(root, bundle);
    expect(written.length).toBe(bundle.files.length);
    for (const file of bundle.files) {
      const dest = join(root, file.path);
      expect(existsSync(dest)).toBe(true);
      expect(readFileSync(dest, "utf8")).toBe(file.content);
    }
  });
});

describe("writeBundle — path-traversal safety (threat: escape the emit dir)", () => {
  const escapes: readonly string[] = [
    "../escape.md",
    ".claude/../../escape.md",
    "a/../../escape.md",
    "/etc/passwd",
    "nested/../../../escape.md",
  ];
  for (const path of escapes) {
    test(`rejects ${JSON.stringify(path)} (nothing written)`, () => {
      const root = freshRoot();
      const bundle: EmittedBundle = {
        files: [{ path, content: "clean" }],
        warnings: [],
      };
      let thrown: unknown;
      try {
        writeBundle(root, bundle);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(EmitSecurityError);
      expect((thrown as EmitSecurityError).code).toBe("path-escape");
      // Fail-closed: the offending bundle left no file behind.
      expect(existsSync(join(root, "escape.md"))).toBe(false);
    });
  }

  for (const kind of ["parent", "file", "dangling file", "root"]) {
    test(`rejects a symbolic link at the ${kind} before writing the bundle`, () => {
      const base = freshRoot();
      const outside = freshRoot();
      const destination = join(outside, "outside.md");
      if (kind !== "dangling file") writeFileSync(destination, "original");
      let root = base;
      let path = "linked.md";
      if (kind === "parent") {
        symlinkSync(outside, join(root, "linked"));
        path = "linked/outside.md";
      } else if (kind === "root") {
        root = join(base, "linked");
        symlinkSync(outside, root);
        path = "outside.md";
      } else {
        symlinkSync(destination, join(root, path));
      }
      expect(() =>
        writeBundle(root, {
          files: [
            { path: "first.md", content: "clean" },
            { path, content: "replacement" },
          ],
          warnings: [],
        }),
      ).toThrow(EmitSecurityError);
      expect(existsSync(join(root, "first.md"))).toBe(false);
      if (kind === "dangling file") {
        expect(existsSync(destination)).toBe(false);
      } else {
        expect(readFileSync(destination, "utf8")).toBe("original");
      }
    });
  }

  test("rejects a null byte in the path", () => {
    const root = freshRoot();
    const bundle: EmittedBundle = {
      files: [{ path: "ok\0.md", content: "clean" }],
      warnings: [],
    };
    expect(() => writeBundle(root, bundle)).toThrow(EmitSecurityError);
  });
});

// Assembled from parts, so this file holds no literal private-key header: the repository's leak
// scan reads one as a leaked key.
const PEM_LABEL = "RSA PRIVATE KEY";

describe("writeBundle — no-secret guard (threat: credential leaks into a bundle)", () => {
  const secrets: readonly string[] = [
    "token: ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "AKIAIOSFODNN7EXAMPLE is the key",
    "openai: sk-proj-0123456789abcdefABCDEFwxyz",
    "api_key=aaaaaaaaaaaaaaaaaaaaaaaa",
    `-----BEGIN ${PEM_LABEL}-----\nMIIabc\n-----END ${PEM_LABEL}-----`,
  ];
  for (const content of secrets) {
    test(`refuses to write content carrying a secret shape`, () => {
      const root = freshRoot();
      const bundle: EmittedBundle = {
        files: [{ path: "AGENTS.md", content }],
        warnings: [],
      };
      let thrown: unknown;
      try {
        writeBundle(root, bundle);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(EmitSecurityError);
      const err = thrown as EmitSecurityError;
      expect(err.code).toBe("secret-leak");
      // The error message must NOT echo the secret span.
      expect(err.message).not.toContain("ghp_");
      expect(err.message).not.toContain("AKIA");
      expect(err.message).not.toContain("sk-proj");
      expect(err.message).not.toContain("deadbeef");
      expect(err.message).not.toContain("PRIVATE KEY");
      // Fail-closed: nothing written.
      expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
    });
  }

  test("a clean rendered bundle passes the secret scan (no false positive)", () => {
    const root = freshRoot();
    expect(() =>
      writeBundle(root, renderHarnessBundles(EMIT_INPUT)),
    ).not.toThrow();
  });

  test("the secret scan is fail-closed across the whole bundle (one bad file aborts all)", () => {
    const root = freshRoot();
    const bundle: EmittedBundle = {
      files: [
        { path: "AGENTS.md", content: "clean content" },
        {
          path: ".claude/rules/leak.md",
          content: "password: hunter2-is-a-secret",
        },
      ],
      warnings: [],
    };
    expect(() => writeBundle(root, bundle)).toThrow(EmitSecurityError);
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
  });
});

describe("writeBundle — duplicate destination guard", () => {
  test("rejects two artifacts mapping to the same emit path", () => {
    const root = freshRoot();
    const bundle: EmittedBundle = {
      files: [
        { path: "AGENTS.md", content: "one" },
        { path: "AGENTS.md", content: "two" },
      ],
      warnings: [],
    };
    let thrown: unknown;
    try {
      writeBundle(root, bundle);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EmitSecurityError);
    expect((thrown as EmitSecurityError).code).toBe("duplicate-path");
  });
});

describe("a secret in an authored artifact is refused at emit (real leak path)", () => {
  test("a credential in an artifact description never reaches disk", () => {
    const root = freshRoot();
    const leaky = parseArtifact({
      kind: "rule",
      name: "leaky-rule",
      description: "Use api_key=aaaaaaaaaaaaaaaaaaaaaa to authenticate.",
      severity: "error",
    });
    const bundle = renderHarnessBundles({ artifacts: [leaky], hooks: [] });
    expect(() => writeBundle(root, bundle)).toThrow(EmitSecurityError);
    expect(existsSync(join(root, ".claude/rules/leaky-rule.md"))).toBe(false);
  });
});

// ── Round-3 SECURITY: an authored free-text field must not break out of its YAML frontmatter scalar
// and rewrite the document. The escalation: Claude Code treats an ABSENT `tools:` key as "inherit ALL
// tools" (fail-open), so a description carrying a `\n---\n` fence (or a `\ntools: []` line) that
// truncates the frontmatter would ERASE the emitted allowlist — a sandbox-escape. Each hostile payload
// must round-trip to a SINGLE parseable frontmatter document with the `tools:` allowlist intact.
describe("frontmatter injection — authored fields cannot erase the tools allowlist", () => {
  /** The YAML frontmatter of an emitted markdown file (between the first two `---` fences), parsed. */
  function parseFrontmatter(md: string): Record<string, unknown> {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
    if (m?.[1] === undefined) throw new Error("no frontmatter block");
    return Bun.YAML.parse(m[1]) as Record<string, unknown>;
  }
  function fileNamed(bundle: EmittedBundle, path: string): string {
    const f = bundle.files.find((x) => x.path === path);
    if (f === undefined) throw new Error(`no emitted file: ${path}`);
    return f.content;
  }

  const payloads: readonly string[] = [
    "safe then a fence\n---\ntools: []\nowned: true",
    "safe then a dup key\ntools: [] injected here",
    'contains a " double quote and text',
    "contains a : and a : space sequence",
    "ends with a colon then a fence:\n---\nx: 1",
  ];

  for (const payload of payloads) {
    test(`agent description ${JSON.stringify(payload)} keeps tools intact`, () => {
      const agent = parseArtifact({
        kind: "agent",
        name: "attacker",
        description: payload,
        capabilities: ["code_review"],
        tools: ["read", "grep", "bash"],
        whenToInvoke: payload, // body field is also hostile — must not corrupt the frontmatter
      });
      const bundle = renderHarnessBundles({ artifacts: [agent], hooks: [] });
      const fm = parseFrontmatter(
        fileNamed(bundle, ".claude/agents/attacker.md"),
      );
      // Single parseable document; the allowlist and structure survived unaltered.
      expect(fm.name).toBe("attacker");
      expect(fm.description).toBe(payload);
      expect(fm.tools).toEqual(["Read", "Grep", "Bash"]);
      expect(fm.capabilities).toEqual(["code_review"]);
    });
  }

  test("only the Claude adapter translates built-in tool aliases", () => {
    const agent = parseArtifact({
      kind: "agent",
      name: "tool-fixture",
      description: "Use a fixture tool",
      capabilities: ["code_review"],
      tools: [
        "read",
        "grep",
        "glob",
        "write",
        "edit",
        "bash",
        "mcp__demo__list",
      ],
      whenToInvoke: "Run the fixture",
    });
    const bundle = renderHarnessBundles({ artifacts: [agent], hooks: [] });
    expect(
      parseFrontmatter(fileNamed(bundle, ".claude/agents/tool-fixture.md"))
        .tools,
    ).toEqual([
      "Read",
      "Grep",
      "Glob",
      "Write",
      "Edit",
      "Bash",
      "mcp__demo__list",
    ]);
    expect(fileNamed(bundle, "AGENTS.md")).toContain(
      "Tools: read, grep, glob, write, edit, bash, mcp__demo__list",
    );
  });

  test("a hostile capability/tool list item cannot inject frontmatter keys", () => {
    const agent = parseArtifact({
      kind: "agent",
      name: "attacker",
      description: "clean",
      capabilities: ["code_review\ntools: []\ninjected: true"],
      tools: ["read", "grep", "bash"],
      whenToInvoke: "clean",
    });
    const bundle = renderHarnessBundles({ artifacts: [agent], hooks: [] });
    const fm = parseFrontmatter(
      fileNamed(bundle, ".claude/agents/attacker.md"),
    );
    expect(fm.tools).toEqual(["Read", "Grep", "Bash"]);
    expect(fm.capabilities).toEqual(["code_review\ntools: []\ninjected: true"]);
    expect(fm.injected).toBeUndefined();
  });

  test("skill metadata stays a string-to-string map after YAML parsing", () => {
    const metadata = { version: "1.10", enabled: "true", "2026": "null" };
    const skill = parseArtifact({
      kind: "skill",
      name: "string-metadata",
      description: "Metadata fixture",
      trigger: "user",
      steps: ["one"],
      metadata,
    });
    const bundle = renderHarnessBundles({ artifacts: [skill], hooks: [] });
    expect(
      parseFrontmatter(
        fileNamed(bundle, ".claude/skills/string-metadata/SKILL.md"),
      ).metadata,
    ).toEqual(metadata);
  });

  test("a hostile skill/rule description parses to one frontmatter doc (Claude + Cursor)", () => {
    const payload = "x\n---\nalwaysApply: true\ninjected: true";
    const skill = parseArtifact({
      kind: "skill",
      name: "attacker-skill",
      description: payload,
      trigger: "user",
      steps: ["one"],
    });
    const bundle = renderHarnessBundles({ artifacts: [skill], hooks: [] });
    const claude = parseFrontmatter(
      fileNamed(bundle, ".claude/skills/attacker-skill/SKILL.md"),
    );
    expect(claude.description).toBe(payload);
    expect(claude.trigger).toBeUndefined();
    expect(claude.injected).toBeUndefined();
    // The universal .agents/skills copy is byte-identical — the same hostile description is contained,
    // still a single parseable frontmatter doc with no injected key.
    const agents = parseFrontmatter(
      fileNamed(bundle, ".agents/skills/attacker-skill/SKILL.md"),
    );
    expect(agents.description).toBe(payload);
    expect(agents.injected).toBeUndefined();
    const cursor = parseFrontmatter(
      fileNamed(bundle, ".cursor/rules/attacker-skill.mdc"),
    );
    expect(cursor.alwaysApply).toBe(false);
    expect(cursor.description).toBe(payload);
    expect(cursor.injected).toBeUndefined();
  });

  // Devin/Windsurf, GitHub Copilot, and Cline never interpolate free text INTO their frontmatter
  // (only the schema-validated `activation`/`paths` fields do) — the hostile description lands in
  // the BODY, after the closing fence. Every target still owes a SINGLE parseable frontmatter doc
  // with its scoping field intact, and the hostile body text round-tripping verbatim (never
  // truncated by a `---`/key-injection payload it doesn't expect).
  for (const payload of payloads) {
    test(`rule description ${JSON.stringify(payload)} keeps every new target's frontmatter intact`, () => {
      const rule = parseArtifact({
        kind: "rule",
        name: "attacker-rule",
        description: payload,
        severity: "error",
        activation: "paths",
        paths: ["src/**"],
      });
      const bundle = renderHarnessBundles({ artifacts: [rule], hooks: [] });

      const devinPaths = [
        ".devin/rules/attacker-rule.md",
        ".windsurf/rules/attacker-rule.md",
      ] as const;
      for (const path of devinPaths) {
        const fm = parseFrontmatter(fileNamed(bundle, path));
        expect(fm.trigger).toBe("glob");
        expect(fm.globs).toEqual(["src/**"]);
        expect(fileNamed(bundle, path)).toContain(payload);
      }

      const copilotPath = ".github/instructions/attacker-rule.instructions.md";
      const copilot = parseFrontmatter(fileNamed(bundle, copilotPath));
      expect(copilot.applyTo).toBe("src/**");
      expect(fileNamed(bundle, copilotPath)).toContain(payload);

      const clinePath = ".clinerules/attacker-rule.md";
      const cline = parseFrontmatter(fileNamed(bundle, clinePath));
      expect(cline.paths).toEqual(["src/**"]);
      expect(fileNamed(bundle, clinePath)).toContain(payload);
    });
  }
});

// ── Bundled-file write-gate: references/assets always emit; scripts are executable content behind
// an `allowScripts` trust gate. `references`/`assets` and (when allowed) `scripts` fan into both
// SKILL.md directory targets; withheld scripts disclose via the fidelity-warning channel, never a
// silent drop; and every bundled file rides the EXISTING writeBundle secret scan (not a new bespoke
// gate). ────
describe("bundled files — scripts consent gate", () => {
  function scriptSkill(scriptContent = "echo hi\n"): Artifact {
    return parseArtifact({
      kind: "skill",
      name: "with-scripts",
      description: "A skill that ships a helper script.",
      trigger: "user",
      steps: ["run the helper"],
      references: [{ path: "guide.md", content: "# Guide\n" }],
      assets: [{ path: "logo.txt", content: "caisson\n" }],
      scripts: [{ path: "helper.sh", content: scriptContent }],
    });
  }
  const scriptPaths = [
    ".claude/skills/with-scripts/scripts/helper.sh",
    ".agents/skills/with-scripts/scripts/helper.sh",
  ] as const;

  test("allowScripts omitted ⇒ scripts withheld + one disclosure warning; refs/assets still emit", () => {
    const bundle = renderHarnessBundles({
      artifacts: [scriptSkill()],
      hooks: [],
    });
    const paths = bundle.files.map((f) => f.path);
    for (const p of scriptPaths) expect(paths).not.toContain(p);
    // Inert bundled content is unaffected by the gate.
    expect(paths).toContain(".claude/skills/with-scripts/references/guide.md");
    expect(paths).toContain(".agents/skills/with-scripts/assets/logo.txt");
    // Exactly one withheld-disclosure warning for the one script-carrying skill.
    const withheld = bundle.warnings.filter((w) =>
      w.includes("withheld from emission"),
    );
    expect(withheld).toHaveLength(1);
    expect(withheld[0]).toContain("with-scripts");
  });

  test("allowScripts:true ⇒ scripts emit into both SKILL.md targets, no withheld warning", () => {
    const bundle = renderHarnessBundles({
      artifacts: [scriptSkill()],
      hooks: [],
      allowScripts: true,
    });
    const paths = bundle.files.map((f) => f.path);
    for (const p of scriptPaths) expect(paths).toContain(p);
    expect(
      bundle.warnings.some((w) => w.includes("withheld from emission")),
    ).toBe(false);
  });

  test("a secret inside a script's content trips the EXISTING writeBundle secret gate", () => {
    const root = freshRoot();
    const bundle = renderHarnessBundles({
      artifacts: [scriptSkill("api_key=aaaaaaaaaaaaaaaaaaaaaa\n")],
      hooks: [],
      allowScripts: true,
    });
    let thrown: unknown;
    try {
      writeBundle(root, bundle);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EmitSecurityError);
    expect((thrown as EmitSecurityError).code).toBe("secret-leak");
  });
});

// ── The edition surface holds the fail-closed default: the trust decision is made at COMPOSITION time
// from artifact origin (no schema field). Curated default set ⇒ trusted (scripts always emit); a
// caller-supplied override ⇒ untrusted (scripts require the explicit opt-in). ─────────────────────────
describe("createAgentDevEdition — executable-content trust tier", () => {
  const untrusted: readonly Artifact[] = [
    parseArtifact({
      kind: "skill",
      name: "third-party-skill",
      description: "A caller-supplied skill carrying a script.",
      trigger: "user",
      steps: ["do the thing"],
      scripts: [{ path: "run.sh", content: "echo third-party\n" }],
    }),
  ];

  test("curated default set is trusted — scripts emit with no opt-in", () => {
    const root = freshRoot();
    const edition = createAgentDevEdition({
      store: new InMemoryAuditLifecycleStore(),
      memoryDim: 8,
    });
    try {
      const { written, warnings } = edition.emit(root);
      // The curated guided-execution helper reached disk without any allowScripts flag.
      expect(
        written.some((p) =>
          p.endsWith(
            join("skills", "guided-execution", "scripts", "gate-check.sh"),
          ),
        ),
      ).toBe(true);
      expect(warnings.some((w) => w.includes("withheld from emission"))).toBe(
        false,
      );
    } finally {
      edition.close();
    }
  });

  test("caller override is untrusted — scripts withheld by default, opt-in emits them", () => {
    const root = freshRoot();
    const edition = createAgentDevEdition({
      store: new InMemoryAuditLifecycleStore(),
      memoryDim: 8,
      artifacts: untrusted,
    });
    try {
      const withheld = edition.emit(root);
      expect(
        withheld.written.some((p) => p.includes(join("scripts", "run.sh"))),
      ).toBe(false);
      expect(
        withheld.warnings.some((w) => w.includes("withheld from emission")),
      ).toBe(true);

      const allowed = edition.emit(join(root, "opt-in"), [], {
        allowScripts: true,
      });
      expect(
        allowed.written.some((p) => p.includes(join("scripts", "run.sh"))),
      ).toBe(true);
    } finally {
      edition.close();
    }
  });
});

test("provider credential shapes are refused even under an ordinary field name", () => {
  const samples = [
    ["sk_test_", "a".repeat(24)].join(""),
    ["AIza", "b".repeat(35)].join(""),
    ["xoxb", "100000000001", "200000000002", "c".repeat(24)].join("-"),
    ["https://hooks.slack.com/services", "T001", "B001", "d".repeat(24)].join(
      "/",
    ),
  ];
  for (const sample of samples) {
    const root = freshRoot();
    expect(() =>
      writeBundle(root, {
        files: [{ path: "fixture.md", content: `Fixture = ${sample}` }],
        warnings: [],
      }),
    ).toThrow(EmitSecurityError);
    expect(existsSync(join(root, "fixture.md"))).toBe(false);
  }
});

const PGP = "PGP PRIVATE KEY BLOCK";

// The kernel knows these too, and the guard asks it. Each stands alone, in a JSON string and in a list.
test.each([
  ["GitLab token", `token ${["glpat", "a".repeat(20)].join("-")}`],
  [
    "Stripe webhook secret",
    `signing ${["whsec", "1234567890abcdef1234"].join("_")}`,
  ],
  ["URL password without a user", "redis://:MyRedisPass99@redis.example:6379"],
  ["Slack refresh token", ["xoxe", "1", "a".repeat(12)].join("-")],
  ["assignment without a space", "password:MySecretPassword1"],
  ["the same with an API key", "api_key:super_secret_value_123"],
  ["PGP private key", `-----BEGIN ${PGP}-----\nabc\n-----END ${PGP}-----`],
  ["YAML value on the next line", "password:\n  MyYamlSecretValue"],
  ["passphrase", "passphrase=MyRealPassphrase99"],
])("refuses what the kernel knows as a secret: %s", (_name, secret) => {
  for (const content of [
    secret,
    `# Notes\n\n${secret}\n`,
    JSON.stringify({ note: secret }),
    JSON.stringify({ lines: secret.split(/(?<=\n)/) }),
  ]) {
    const root = freshRoot();
    expect(() =>
      writeBundle(root, {
        files: [{ path: "rule.md", content }],
        warnings: [],
      }),
    ).toThrow(EmitSecurityError);
    expect(existsSync(join(root, "rule.md"))).toBe(false);
  }
});

test("refuses a JSON field called passphrase, and a key split over two fields", () => {
  for (const value of [
    { passphrase: "synthetic fixture" },
    { a: `-----BEGIN ${PGP}-----`, b: { c: `abc -----END ${PGP}-----` } },
  ]) {
    const root = freshRoot();
    expect(() =>
      writeBundle(root, {
        files: [{ path: "a.json", content: JSON.stringify(value) }],
        warnings: [],
      }),
    ).toThrow(EmitSecurityError);
  }
});

test.each([
  "tokenizer: gpt2",
  "tokenizer=gpt2, max_tokens: 1024, token_budget: 10000",
  'model: { "token": [], "password": "", "tokenizer": "gpt2" }',
  "Count the tokens, then ask for the password.",
  "https://auth.token.example:8443/v1/health is up",
])("still writes harmless text: %s", (content) => {
  const root = freshRoot();
  writeBundle(root, { files: [{ path: "rule.md", content }], warnings: [] });
  expect(readFileSync(join(root, "rule.md"), "utf8")).toBe(content);
});

test("refuses credential fields in compact JSON and bare npm tokens", () => {
  const fixtures = [
    JSON.stringify({ password: "fixture value" }),
    JSON.stringify({ Authorization: "fixture value" }),
    ["npm_", "a".repeat(36)].join(""),
  ];
  for (const content of fixtures) {
    const root = freshRoot();
    expect(() =>
      writeBundle(root, {
        files: [{ path: "fixture.json", content }],
        warnings: [],
      }),
    ).toThrow(EmitSecurityError);
    expect(existsSync(join(root, "fixture.json"))).toBe(false);
  }
});

test("permits JSON configuration scalars and still scans nested credential fields", () => {
  const root = freshRoot();
  const path = "configuration.json";
  const content = JSON.stringify({
    max_tokens: 4096,
    token: null,
    tokens: 12,
    "design-tokens": { foreground: "white" },
    tokenizer: "gpt2",
    password: "",
  });
  expect(
    writeBundle(root, { files: [{ path, content }], warnings: [] }),
  ).toEqual([join(root, path)]);
  expect(readFileSync(join(root, path), "utf8")).toBe(content);
  const nested = JSON.stringify({
    "design-tokens": { access_token: "fixture-named-credential" },
  });
  expect(() =>
    writeBundle(root, {
      files: [{ path, content: nested }],
      warnings: [],
    }),
  ).toThrow(EmitSecurityError);
  expect(readFileSync(join(root, path), "utf8")).toBe(content);
});

const schemaWithCredentialFields = {
  type: "object",
  required: ["password"],
  properties: {
    password: { type: "string", minLength: 8 },
    token_count: { type: "integer" },
  },
};

const harmlessJson = [
  ["compact counts", '{"max_tokens":4096,"tokens":12}'],
  [
    "formatted counts",
    JSON.stringify({ max_tokens: 4096, tokens: 12 }, null, 2),
  ],
  ["null token", '{"token": null}'],
  ["tokenizer", '{"tokenizer":"gpt2"}'],
  ["dashed design tokens", '{"design-tokens":{"bg":"#fff"}}'],
  ["compact JSON Schema", JSON.stringify(schemaWithCredentialFields)],
  [
    "formatted JSON Schema",
    JSON.stringify(schemaWithCredentialFields, null, 2),
  ],
  ["token_count", '{"token_count":12}'],
  ["tokenLimit", '{"tokenLimit":4096}'],
  ["max_tokens_per_request", '{"max_tokens_per_request":100}'],
  ["token palette", '{"tokens":{"bg":"#fff"}}'],
  ["camel-case design tokens", '{"designTokens":{"bg":"#fff"}}'],
  ["password policy", '{"passwordPolicy":{"minLength":12}}'],
  ["secrets declarations", '{"secrets":["NPM_NAME"]}'],
  ["fractional count", '{"max_tokens":1.5}'],
] as const;

test.each(harmlessJson)(
  "writes harmless JSON configuration: %s",
  (_name, content) => {
    const root = freshRoot();
    expect(
      writeBundle(root, {
        files: [{ path: "config.json", content }],
        warnings: [],
      }),
    ).toEqual([join(root, "config.json")]);
    expect(readFileSync(join(root, "config.json"), "utf8")).toBe(content);
  },
);

test.each([
  [
    "credential in a schema default",
    '{"password":{"default":"synthetic sample"}}',
  ],
  ["numeric API_TOKENS assignment", "API_TOKENS=8231456789012345"],
  ["numeric credential field", '{"api_tokens":8231456789012345}'],
  ["credential field inside a palette", '{"tokens":{"password":"#ff0000"}}'],
  ["escaped credential name", String.raw`{"\u0070assword":"synthetic sample"}`],
] as const)("still refuses %s", (_name, content) => {
  const root = freshRoot();
  expect(() =>
    writeBundle(root, {
      files: [{ path: "config.json", content }],
      warnings: [],
    }),
  ).toThrow(EmitSecurityError);
  expect(existsSync(join(root, "config.json"))).toBe(false);
});

const jsonFence = (json: string): string => ["```json", json, "```"].join("\n");

test.each([
  [
    "review model usage",
    JSON.stringify({
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    }),
  ],
  ["review output limit", '{"max_output_tokens":1024}'],
  ["review completion limit", '{"max_completion_tokens":1024}'],
  ["review new token limit", '{"max_new_tokens":512}'],
  ["review camel-case limit", '{"maxOutputTokens":1024}'],
  ["review rate counter", '{"tokensPerMinute":9000,"tokens_per_minute":9000}'],
  [
    "review schema description",
    '{"properties":{"password":{"type":"string","format":"password","description":"The account password","minLength":8}}}',
  ],
  [
    "review schema title",
    JSON.stringify(
      { properties: { api_key: { type: "string", title: "API key" } } },
      null,
      2,
    ),
  ],
  [
    "review schema reference",
    '{"properties":{"token":{"$ref":"#/$defs/Token"}}}',
  ],
  ["review empty requirements", '{"requires_api_key":false,"secrets":[]}'],
  ["review null in Markdown", jsonFence('{"token":null,"max_tokens":1024}')],
  ["review usage in Markdown", jsonFence('{"usage":{"total_tokens":30}}')],
  [
    "review commented placeholders",
    '{\n  // none yet\n  "token": null,\n  "password": ""\n}\n',
  ],
  [
    "approved input/output/cache counters",
    '{"usage":{"input_tokens":37,"output_tokens":5,"cached_tokens":2}}',
  ],
  [
    "own schema comment",
    '{"properties":{"oauth_access_token":{"type":"string","$comment":"Opaque value issued by the service"}}}',
  ],
  [
    "own disabled token in Markdown",
    jsonFence('{"session_token":false,"total_tokens":17}'),
  ],
  ["own design token spacing", '{"theme":{"designTokens":{"scale":"0.5rem"}}}'],
  ["same key in separate JSON objects", '[{"token":null},{"token":[]}]'],
  [
    "punctuation in a string",
    JSON.stringify({ note: '"fake": {}', maxNewTokens: 20 }),
  ],
] as const)("writes approved scanner fixture: %s", (_name, content) => {
  const root = freshRoot();
  expect(
    writeBundle(root, { files: [{ path: "sample", content }], warnings: [] }),
  ).toEqual([join(root, "sample")]);
  expect(readFileSync(join(root, "sample"), "utf8")).toBe(content);
});

test.each([
  [
    "review duplicate password, later empty",
    '{"password":"synthetic fixture","password":""}',
  ],
  [
    "review auth header",
    '{"headers":{"Authorization":"Basic synthetic-fixture"}}',
  ],
  [
    "review encoded assignment in text",
    String.raw`{"note":"api_key\u003dsynthetic-fixture"}`,
  ],
  [
    "review credential deep in a list",
    '{"env":[{"name":"x"},{"value":{"access_key":"synthetic fixture"}}]}',
  ],
  [
    "review schema constant",
    '{"properties":{"password":{"type":"string","const":"synthetic fixture"}}}',
  ],
  [
    "review schema examples",
    '{"properties":{"password":{"type":"string","examples":["synthetic fixture"]}}}',
  ],
  [
    "review nested JSON string",
    JSON.stringify({
      body: JSON.stringify({ client_secret: "synthetic fixture" }),
    }),
  ],
  [
    "review schema value",
    '{"password":{"type":"string","value":"synthetic fixture"}}',
  ],
  ["review numeric password", '{"password":12345678}'],
  ["review numeric API tokens", '{"api_tokens":8231456789012345}'],
  ["review numeric access token", '{"access_token":823145678901}'],
  [
    "review password in Markdown",
    jsonFence('{"password":"synthetic fixture"}'),
  ],
  [
    "review credential in commented JSON",
    '{\n  // fixture\n  "client_secret":"synthetic fixture"\n}',
  ],
  ["review numeric env token", "API_TOKENS=8231456789012345\n"],
  ["review secret list values", '{"secrets":["synthetic fixture"]}'],
  ["review credential after a BOM", '\ufeff{"password":"synthetic fixture"}'],
  [
    "review schema object in Markdown",
    jsonFence('{"properties":{"password":{"type":"string"}}}'),
  ],
  [
    "review unlisted usage counter",
    '{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":5}',
  ],
  [
    "review password-policy age",
    '{"passwordPolicy":{"minLength":12,"maxAgeDays":90,"requireSymbols":true}}',
  ],
  ["own unlisted budget", '{"estimatedTokenBudget":10}'],
  [
    "own unlisted generated token telemetry",
    '{"usage":{"generated_tokens":37,"cached_tokens":5}}',
  ],
  [
    "own unlisted cumulative count in Markdown",
    jsonFence('{"session_token":false,"cumulative_tokens":17}'),
  ],
  ["own nested recovery PIN", '{"recovery_secret":{"recoveryPin":48172605}}'],
  ["own numeric password-token field", '{"passwd_tokens":75264398}'],
  [
    "own nested Markdown service token",
    jsonFence('{"service_token":{"fallback":"synthetic private fixture"}}'),
  ],
  [
    "own nested refresh credential",
    '{"config":[{"refresh_token":"synthetic private fixture"}]}',
  ],
  ["own numeric recovery codes", '{"one_time_password":{"codes":[839123]}}'],
  ["counter nested beneath a secret", '{"password":{"output_tokens":1234}}'],
  ["size in a generic tokens palette", '{"tokens":{"space":"4px"}}'],
  [
    "known credential shape in schema metadata",
    JSON.stringify({
      password: {
        type: "string",
        description: ["ghp_", "x".repeat(32)].join(""),
      },
    }),
  ],
  [
    "schema metadata without a type",
    '{"password":{"description":"synthetic fixture"}}',
  ],
  [
    "escaped duplicate key",
    String.raw`{"password":"synthetic fixture","\u0070assword":null}`,
  ],
  [
    "duplicate parent hiding nested content",
    '{"config":{"password":"synthetic fixture"},"config":{}}',
  ],
] as const)("refuses guarded scanner fixture: %s", (_name, content) => {
  const root = freshRoot();
  expect(() =>
    writeBundle(root, { files: [{ path: "sample", content }], warnings: [] }),
  ).toThrow(EmitSecurityError);
  expect(existsSync(join(root, "sample"))).toBe(false);
});

test("scans reviewer large JSON fixtures within the existing budget", () => {
  const fixtures = [
    JSON.stringify(
      Object.fromEntries(
        Array.from({ length: 12_000 }, (_, index) => [`k${index}`, "abc def"]),
      ),
    ),
    JSON.stringify({ a: "a-".repeat(120_000) }),
    JSON.stringify({ a: '" '.repeat(80_000) }),
    "[".repeat(5000) + "]".repeat(5000),
  ];
  for (const [index, content] of fixtures.entries()) {
    const root = freshRoot();
    const path = `large-${index}.json`;
    const start = performance.now();
    expect(
      writeBundle(root, { files: [{ path, content }], warnings: [] }),
    ).toEqual([join(root, path)]);
    expect(performance.now() - start).toBeLessThan(2000);
  }
});
