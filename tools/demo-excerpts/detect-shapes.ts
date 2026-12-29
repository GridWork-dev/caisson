// Names the credential shape in a text, for `scanner.test.ts`, which scans the source files embedded in
// the demo page. A pure string -> label function: no execution, no dynamic import, no I/O.
import { looksLikeSecret } from "../../packages/kernel/src/secret-scrub.ts";

// Credential shapes that get a label of their own.
// `.test` is run WITHOUT the global flag so it stays stateless across calls.
const SHAPES: readonly {
  readonly label: string;
  readonly re: RegExp;
}[] = [
  {
    label: "PEM private-key block",
    re: /-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?-----END [^\n-]*PRIVATE KEY-----/,
  },
  {
    label: "URL userinfo password",
    re: /[a-z][a-z0-9+.-]*:\/\/[^/:@\s]+:[^/@\s]+@/i,
  },
  { label: "AWS access-key id", re: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    label: "GitHub token",
    re: /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})\b/,
  },
  { label: "OpenAI secret key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/ },
  {
    label: "JWT",
    re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  },
];

/** The detector LABEL of the first credential shape found in `text`, or `undefined` if it is clean. */
export function detectSecretShape(text: string): string | undefined {
  for (const shape of SHAPES) {
    if (shape.re.test(text)) return shape.label;
  }
  // Everything else, such as an assignment whose key names a credential, is left to the shared rule.
  if (looksLikeSecret(text)) return "secret-named assignment";
  return undefined;
}
