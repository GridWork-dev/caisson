// src/secret-scrub.ts — the shared credential-shape scrub predicate (moved from
// `local-store/src/embed-scrub-guard.ts` where it was originally introduced for the cloud-embed
// guard). Lives in `kernel` — the lowest-license, zero-dep home both `local-store` (cloud-egress)
// and `guardrails` (the `guard.ts` cheap pre-screen) already depend on — so the predicate has
// exactly ONE implementation instead of a second/third re-derivation per consumer.
//
// Scrub contract (golden-pinned at `local-store/src/__golden__/scrub.json`, applied in this fixed
// order, each secret span collapsing to the constant sentinel `[REDACTED]` — no entropy is ever
// echoed):
//   A. PEM private-key block  → the whole armored block to the sentinel.
//   B. URL userinfo password  (`scheme://user:pass@host`) → `scheme://user:[REDACTED]@host`.
//   C. Secret-NAMED assignment (`<key><sep><value>`, key in the secret-name set) → drop the value.
//      Every assignment on a line is looked at, in `key=value`, header, YAML, query-string and JSON
//      form. When the end of a value is not certain, the rest of the line goes with it.
//   D. Bare inline token shape (AWS / GitHub / OpenAI / JWT, no key=value context) → the sentinel.
// Non-secret text passes through unchanged (no false-positive redaction).
/** The single redaction sentinel every secret span collapses to (constant — never leaks entropy). */
const REDACTION = "[REDACTED]";

// Every rule below scans a long run of ordinary characters once. A single pattern that can start at
// many positions inside one run, and reads to the end of the run from each, takes quadratic time on
// text as plain as a long base64 string. So each rule makes one attempt per run, and the patterns
// repeat single character classes only: a repeated group keeps state per repetition, which on a
// run of a few megabytes makes one engine give up without a match and another throw. The scrub test
// compares the result with the one-pattern forms on generated text.

// A — any armored "... PRIVATE KEY ..." block (RSA/EC/OPENSSH/PGP) collapses whole. The header and
// the footer are two patterns walked by `scrubPemBlocks`: one lazy `header[\s\S]*?footer` pattern
// rescans to the end of the text from every header that has no footer after it.
const PEM_HEADER = /-----BEGIN [^\n-]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_FOOTER = /-----END [^\n-]*PRIVATE KEY(?: BLOCK)?-----/g;

function scrubPemBlocks(text: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    PEM_HEADER.lastIndex = pos;
    const header = PEM_HEADER.exec(text);
    if (header === null) break;
    PEM_FOOTER.lastIndex = header.index + header[0].length;
    const footer = PEM_FOOTER.exec(text);
    // No footer after this header means none after any later header either.
    if (footer === null) break;
    out += text.slice(pos, header.index) + REDACTION;
    pos = footer.index + footer[0].length;
  }
  return out + text.slice(pos);
}

// B — URL userinfo: drop ONLY the password, keep the scheme, username, and host/port/path. A scheme
// is the tail of a run of scheme characters, from any letter in it, so the run needs one letter;
// leading digits and punctuation are skipped. The user name may be empty (`redis://:password@host`).
const URL_USERINFO =
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/[^/:@\s]*:/gi;
const AUTHORITY_REST = /[^/\s]*/y;
const AFTER_URL = /["'`,;<>\\]/g;

/**
 * The password ends at the LAST `@` of the host part, because people do write an unencoded `@` in it.
 * After the first `@` a quote, a comma or a bracket ends the URL: an `@` behind it is other text.
 */
function scrubUrlPasswords(text: string): string {
  let out = "";
  let pos = 0;
  URL_USERINFO.lastIndex = 0;
  for (
    let url = URL_USERINFO.exec(text);
    url !== null;
    url = URL_USERINFO.exec(text)
  ) {
    const from = url.index + url[0].length;
    // Without a password, what looked like a user name may be the scheme of the next URL.
    URL_USERINFO.lastIndex = url.index + url[0].indexOf("://") + 3;
    const rest = matchesAt(AUTHORITY_REST, text, from) ?? "";
    const first = rest.indexOf("@");
    if (first === -1) continue;
    AFTER_URL.lastIndex = first;
    const length = rest.lastIndexOf(
      "@",
      AFTER_URL.exec(rest)?.index ?? rest.length,
    );
    if (length === 0) continue;
    out += text.slice(pos, from) + REDACTION;
    pos = from + length;
    URL_USERINFO.lastIndex = pos;
  }
  return out + text.slice(pos);
}

// C — a `<key><sep><value>` assignment whose KEY names a secret; the value is dropped, the key and
// its exact separator are preserved. The key is a whole run of key characters, so one attempt settles
// the run. Text after an assignment that is NOT secret is scanned like any other text: the scan goes
// on right after the key, and nothing here reads to the end of a line before a secret name is found.
// Without that second half a line of `a=a=a=…` would take quadratic time.
const KEY_RUN = /[A-Za-z0-9_-]+/g;
// What may stand between a key and its value: closing quotes or a bracket (`"key":`, `[key]=`, also
// backslash-escaped or percent-encoded), then `=` or `:`. `::` and `://` are not separators.
const SEPARATOR =
  /(?:[\\"'`\]]|%(?:22|27|5[CD])){0,8}[^\S\n]*(?:=|:(?!:|\/\/)|%3[AD])[^\S\n]*/iy;
// Case-insensitive substring set of secret-bearing key names.
const SECRET_NAME =
  /api[_-]?key|secret|token|passwd|password|passphrase|pwd|authorization|bearer|access[_-]?key|private[_-]?key/i;
// Only the two headers. Many harmless names contain the word, such as `cookie_banner`.
const COOKIE_HEADER = /^(?:set-)?cookie$/i;
// The same names written as two words. The run is only `key`, so the word before it is looked at too.
const SPACED_NAME = /(?:api|access|private|secret)[^\S\n]key$/i;
const SPACED_NAME_LEAD = "private ".length;
// `arn:aws:secretsmanager:<region>:<account>:secret:…` and `urn:ietf:params:oauth:token-type:…` are
// colon-separated names, not assignments. Only their fixed part is skipped, up to the word that gives the
// kind of resource, and only when it has exactly this form: anything else after `arn:` may be a secret.
const RESOURCE_NAME_START = /^(?:arn|urn)$/i;
const RESOURCE_NAME_REST =
  /:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(?:\d{12}|aws)?:[a-z-]*|:ietf:params:oauth:[a-z-]+/iy;

// A bare JSON value (or an already redacted one), only when the value clearly ends there.
const BARE_VALUE = /(?:\[REDACTED\]|[\w.+-]+)(?=[^\S\n]*(?:[,}\]\n]|$))/y;
const VALUE_ENDS_HERE = /[^\S\n]*(?:[,}\]\n]|$)/y;
const EMPTY_WORD = /^(?:null|none|true|false)$/i;
// A YAML block marker (`|`, `>-`, `|2 # note`) or an opening bracket at the end of the line.
const VALUE_OPENS = /^[|>][\d+-]*(?:\s+#.*)?$|[[{(]$/;
const COUNT = /^\d+$/;
const COUNT_NAME = /tokens$/i;
const COUNT_AHEAD = /\d+(?=[\s,;&)}\]]|\.(?:\s|$)|$)/y;

// What may follow `name:` without a space when it is no assignment at all: the port behind a host name or
// the redacted password behind a user name (`https://auth-token:8443/`), the version of a container image
// (`org/token:v1.2.3`), and a type in source code (`token: string,`).
const PORT_OR_PASSWORD = /\d{1,5}(?![\w.-])|\[REDACTED\]@/y;
const IMAGE_VERSION = /v?\d{1,9}(?:\.\d{1,9}){1,4}(?![\w-]|\.\w)/y;
const TYPE_NAME =
  /(?:string|number|boolean|unknown|any|str|int|bool|bytes)(?=[^\S\n]*(?:[,;)}\]]|\n|$))/y;
const AUTHORITY_LEAD = /:\/\/[^\s/?#"'<>]*$/;
const MAX_AUTHORITY = 256;

/** `name:` followed by something that cannot be a secret. */
function isNotAssignment(
  text: string,
  nameAt: number,
  separator: string,
  at: number,
): boolean {
  if (!separator.startsWith(":")) return false;
  if (matchesAt(TYPE_NAME, text, at) !== null) return true;
  if (separator !== ":") return false;
  if (matchesAt(PORT_OR_PASSWORD, text, at) !== null) {
    const lead = text.slice(Math.max(0, nameAt - MAX_AUTHORITY), nameAt);
    return AUTHORITY_LEAD.test(lead);
  }
  return (
    text[nameAt - 1] === "/" && matchesAt(IMAGE_VERSION, text, at) !== null
  );
}

function matchesAt(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

function namesSecret(text: string, run: string, at: number): boolean {
  if (SECRET_NAME.test(run) || COOKIE_HEADER.test(run)) return true;
  if (run.toLowerCase() !== "key") return false;
  const from = Math.max(0, at - SPACED_NAME_LEAD);
  return SPACED_NAME.test(text.slice(from, at + run.length));
}

/** A value's `[from, to)` span, empty when there is nothing to hide. */
type Span = readonly [from: number, to: number];

/**
 * The value of a QUOTED key (`"key": value`) when its end is certain: a closed string or a bare word
 * with a comma, a closing bracket or the end of the line behind it. `null` when it is not certain.
 */
function jsonValue(text: string, key: string, at: number): Span | null {
  const quote = text[at];
  if (quote === '"' || quote === "'") {
    let end = at + 1;
    while (end < text.length && text[end] !== quote && text[end] !== "\n") {
      end += text[end] === "\\" && text[end + 1] !== "\n" ? 2 : 1;
    }
    if (text[end] !== quote) return null;
    if (matchesAt(VALUE_ENDS_HERE, text, end + 1) === null) return null;
    return [at + 1, end];
  }
  const word = matchesAt(BARE_VALUE, text, at);
  if (word === null) return null;
  const harmless =
    EMPTY_WORD.test(word) || (COUNT.test(word) && COUNT_NAME.test(key));
  return [at, harmless ? at : at + word.length];
}

/**
 * The value of any other key: the rest of its line. When the value only opens there (a YAML `|` or `>`, an
 * opening bracket, or nothing yet behind a key that starts the line), the lines below that are indented
 * deeper belong to it too.
 */
function lineValue(text: string, keyAt: number, at: number): Span {
  const eol = lineEnd(text, at);
  const rest = text.slice(at, eol).trimEnd();
  if (rest !== "" && !VALUE_OPENS.test(rest)) return [at, eol];
  const lineStart = keyAt === 0 ? 0 : text.lastIndexOf("\n", keyAt - 1) + 1;
  const lead = text.slice(lineStart, keyAt);
  const startsLine = /^[\s"'-]*$/.test(lead);
  if (!startsLine && rest === "") return [at, eol];
  const column = startsLine
    ? lead.replace(/["']$/, "").length
    : lead.length - lead.trimStart().length;
  let end = eol;
  for (let line = eol + 1; line <= text.length;) {
    const next = lineEnd(text, line);
    const body = text.slice(line, next).trimStart();
    const indent = next - line - body.length;
    if (body !== "") {
      const inside =
        indent > column || (indent === column && body.startsWith("- "));
      if (!inside) break;
      end = next;
    }
    line = next + 1;
  }
  return rest === "" && end === eol ? [at, at] : [at, end];
}

function scrubSecretAssignments(text: string): string {
  let out = "";
  let pos = 0;
  let resourceNameEnd = 0;
  KEY_RUN.lastIndex = 0;
  for (let run = KEY_RUN.exec(text); run !== null; run = KEY_RUN.exec(text)) {
    const key = run[0];
    const keyEnd = run.index + key.length;
    const separator = matchesAt(SEPARATOR, text, keyEnd);
    if (separator === null) continue;
    if (keyEnd > resourceNameEnd && RESOURCE_NAME_START.test(key)) {
      const rest = matchesAt(RESOURCE_NAME_REST, text, keyEnd);
      if (rest !== null) resourceNameEnd = keyEnd + rest.length;
    }
    if (!namesSecret(text, key, run.index)) continue;
    if (separator === ":" && keyEnd <= resourceNameEnd) continue;
    const at = keyEnd + separator.length;
    const quoted = separator[0] === '"' || separator[0] === "'";
    if (!quoted && isNotAssignment(text, run.index, separator, at)) continue;
    if (!quoted && COUNT_NAME.test(key)) {
      if (matchesAt(COUNT_AHEAD, text, at) !== null) continue;
    }
    const [from, to] =
      (quoted ? jsonValue(text, key, at) : null) ??
      lineValue(text, run.index, at);
    if (from === to) continue;
    out += text.slice(pos, from) + REDACTION;
    pos = to;
    KEY_RUN.lastIndex = to;
  }
  return out + text.slice(pos);
}

// D — bare inline token shapes with no key=value context (the fallback once A–C have run). Taking one out
// can complete an assignment that C could not see before, so C then looks once more.
const INLINE_TOKENS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access-key id
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, // GitHub fine-grained PAT
  /\bghs_[A-Za-z0-9._-]{36,}/g, // GitHub App installation token, also in the form ghs_<app id>_<JWT>
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub classic token (ghp_/gho_/ghu_/ghs_/ghr_)
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab personal access token
  /\bnpm_[A-Za-z0-9]{36,}\b/g, // npm access token
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, // Slack token
  /https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]{12,}/g, // Slack incoming webhook
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe secret or restricted key
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g, // Stripe webhook secret
  /\bAIza[A-Za-z0-9_-]{35}/g, // Google API key
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, // OpenAI secret key
];
// JWT (header.payload.signature), tried at each `eyJ` that follows a word boundary. Every `eyJ` in
// one run of token characters reads to the same end, so a failed attempt skips the rest of the run.
const JWT_AT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/y;
const TOKEN_RUN_REST = /[A-Za-z0-9_-]*/y;
const WORD_CHAR = /\w/;

function scrubJwts(text: string): string {
  let out = "";
  let pos = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf("eyJ", from);
    if (at === -1) break;
    from = at + 3;
    if (at > 0 && WORD_CHAR.test(text[at - 1] ?? "")) continue;
    JWT_AT.lastIndex = at;
    const token = JWT_AT.exec(text);
    if (token === null) {
      TOKEN_RUN_REST.lastIndex = from;
      TOKEN_RUN_REST.exec(text);
      from = TOKEN_RUN_REST.lastIndex;
      continue;
    }
    out += text.slice(pos, at) + REDACTION;
    pos = at + token[0].length;
    from = pos;
  }
  return out + text.slice(pos);
}

/**
 * Scrub credential-bearing spans from `text` before it egresses (a cloud embedder call, a guarded
 * gateway request/response leg). Pure + deterministic (no clock/randomness/env) and idempotent —
 * re-scrubbing already-scrubbed text is a no-op. The exact input→output table is pinned by the
 * `scrub` golden (`local-store/src/__golden__/scrub.json`) so the contract cannot drift.
 */
export function scrubForEgress(text: string): string {
  let out = scrubPemBlocks(text);
  out = scrubUrlPasswords(out);
  out = scrubSecretAssignments(out);
  const assigned = out;
  for (const re of INLINE_TOKENS) out = out.replace(re, REDACTION);
  out = scrubJwts(out);
  return out === assigned ? out : scrubSecretAssignments(out);
}

/**
 * `true` when `text` carries a span the egress scrub would redact — a predicate a caller can use to
 * refuse or flag content before it ever reaches a backend (the `guard.ts` `"secret"` GuardCategory,
 * the `local-store` cloud-egress guard).
 */
export function looksLikeSecret(text: string): boolean {
  return scrubForEgress(text) !== text;
}
