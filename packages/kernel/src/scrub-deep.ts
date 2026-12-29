// src/scrub-deep.ts — the deep/recursive object scrubber (SOC2/HIPAA compliance-evidence egress).
// `scrubForEgress` (./secret-scrub.ts) scrubs credential SPANS inside ONE string. Structured
// evidence — an error object, a telemetry record, a captured event — egresses as a nested object,
// and its PHI/PII risk is carried in KEY NAMES (`patient_email`, `firstName`) as much as in leaf
// values. `scrubDeep` composes the string scrubber over every leaf AND drops any subtree whose key
// names a PHI/PII field or a secret.
//
// Pure + zero-dep, kept here alongside the string scrubber — distinct from observability's flat,
// in-place, OTel-span-shaped `scrubAttributes`. Lives in a sibling file (not appended to
// `secret-scrub.ts`) to match its golden file, `__golden__/scrub-deep.json`.
import { mapFields } from "./scrub-keys.ts";
import { scrubForEgress } from "./secret-scrub.ts";

/** The single redaction sentinel a redacted subtree collapses to (mirrors secret-scrub's, constant). */
const REDACTION = "[REDACTED]";
/** A revisited node in a cyclic input collapses here so the recursion terminates (never hangs). */
const CIRCULAR = "[CIRCULAR]";

/**
 * Case-insensitive substring set of PHI/PII key names. Tested (by {@link isRedactedKey}) against
 * TWO forms of the key: the SEPARATOR-STRIPPED lowercased form so snake_case and camelCase
 * multi-word literals both hit (`date_of_birth` and `dateOfBirth` both normalize to
 * `dateofbirth`), AND the separator-PRESERVING lowercased raw key so the word-anchored `dob`/`mrn`
 * tokens see `_`/`-` as real boundaries (`user_dob` — stripping first would collapse it to
 * `userdob`, where the anchor's lookbehind sees `r` and misses). Deliberately conservative —
 * over-redaction (`ipAddress` caught by `address`) is the fail-safe direction for a
 * compliance-evidence egress scrub. Owned here as the reusable set, unifying observability's
 * `SENSITIVE_ATTRIBUTE_KEY` intent.
 */
export const PHI_KEY =
  /email|ssn|socialsecurity|dateofbirth|birthdate|(?<![a-z])dob(?![a-z])|phone|firstname|lastname|fullname|address|(?<![a-z])mrn(?![a-z])|patient/i;

// Forced duplicate of secret-scrub's private SECRET_NAME set — that file is unreachable to edit
// (host write-guard hard-blocks the "secret"-in-filename) so it can't export the constant. Unify
// (export SECRET_NAME from secret-scrub, import here) once the guard is relaxed. Both copies are
// golden-pinned, so drift shows up as a failing fixture.
const SECRET_KEY_NAME =
  /api[_-]?key|secret|token|passwd|password|pwd|authorization|bearer|access[_-]?key|private[_-]?key/i;

/** Strip `_`/`-`/whitespace and lowercase so snake_case, camelCase, and kebab keys normalize alike. */
function normalizeKey(key: string): string {
  return key.replace(/[_\-\s]/g, "").toLowerCase();
}

/**
 * Split camelCase/PascalCase runs into space-delimited words so the ANCHORED short tokens
 * (`dob`, `mrn`) see a real boundary in a camelCase key. Neither existing form can: stripping
 * fuses `userDob` to `userdob` (lookbehind sees `r`), and the raw lowercased form is `userdob`
 * too. Only a separator inserted at the case change exposes the boundary. `user_dob` already
 * worked via the raw arm; `userDob` did not, and the golden fixture happens to carry only the
 * snake_case form, which is why it went unnoticed.
 */
function splitWords(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase();
}

/**
 * A key whose NAME alone means its whole subtree must drop (a PHI/PII field or a secret name).
 * PHI_KEY runs against both the stripped `norm` form (multi-word literals) and the raw lowercased
 * key (separators intact, so the anchored `dob`/`mrn` tokens see a real boundary) — see the
 * {@link PHI_KEY} doc comment. SECRET_KEY_NAME's alternatives already encode their own optional
 * separator (`api[_-]?key`), so `norm` alone covers it.
 */
function isRedactedKey(key: string): boolean {
  const norm = normalizeKey(key);
  return (
    PHI_KEY.test(norm) ||
    PHI_KEY.test(key.toLowerCase()) ||
    PHI_KEY.test(splitWords(key)) ||
    SECRET_KEY_NAME.test(norm)
  );
}

/**
 * Give a Date, an Error, a Map or a Set a form whose content can be walked. They keep it outside their
 * enumerable properties, so walking them as they are yields `{}` and the content is lost. A Map becomes
 * an object, so its keys are checked like any other key.
 */
export function plainForm(value: object): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (value instanceof Error) {
    return { ...value, name: value.name, message: value.message };
  }
  if (value instanceof Map) {
    return Object.fromEntries(
      Array.from(value, ([k, v]: [unknown, unknown]) => [String(k), v]),
    );
  }
  return value instanceof Set ? [...(value as Set<unknown>)] : value;
}

/**
 * Recursively redact a JSON-ish value for egress. A key whose NAME matches {@link PHI_KEY} or the
 * secret-name set drops its whole subtree to `"[REDACTED]"`; every surviving string leaf and key is run
 * through {@link scrubForEgress} (credential spans). Arrays keep order; a cycle collapses to
 * `"[CIRCULAR]"` (never hangs). Pure, deterministic, idempotent, and returns a NEW value — the input
 * is never mutated (unlike observability's in-place span pass).
 */
export function scrubDeep(value: unknown): unknown {
  return scrubNode(value, new WeakSet<object>());
}

function scrubNode(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return scrubForEgress(value);
  // number / boolean / null / undefined / bigint / symbol / function — nothing to redact by name.
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return CIRCULAR;
  seen.add(value);
  const plain = plainForm(value);
  let out: unknown = plain;
  if (Array.isArray(plain)) {
    out = plain.map((item) => scrubNode(item, seen));
  } else if (plain !== null && typeof plain === "object") {
    out = mapFields(plain, (k, v) =>
      isRedactedKey(k) ? REDACTION : scrubNode(v, seen),
    );
  }
  // Release after the subtree finishes: a shared (non-cyclic) node reached by two sibling paths is
  // scrubbed each time, not falsely flagged CIRCULAR — only a true ancestor-cycle stays "seen".
  seen.delete(value);
  return out;
}
