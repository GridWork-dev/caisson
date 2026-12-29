// Runtime-neutral PII detection and rewriting. This is the ONE detector used by both the existing
// synchronous Node API and the WebCrypto browser entry; neither surface carries a copied matcher.

export const PII_KINDS = ["email", "ssn", "credit_card", "phone"] as const;
export type PiiKind = (typeof PII_KINDS)[number];

/** The AAD-bound column identity the PII tokenizer seals under. */
export const PII_COLUMN_CONTEXT = "guardrails.pii";

export type RedactMode = "mask" | "hash";
export type PiiMode = RedactMode | "tokenize";

// Work bounds are code-unit based so they can be checked without allocating an encoded copy. Keep
// them internal to the package entries: they are denial-of-service ceilings, not product quotas.
export const MAX_GUARD_TEXT_CODE_UNITS = 100_000;
export const MAX_PII_MATCHES = 1_024;
export const MAX_PII_TOKENS = 1_024;
export const MAX_PII_ENVELOPE_CODE_UNITS = 262_144;
const MAX_PII_TOTAL_ENVELOPE_CODE_UNITS = 2_097_152;
const MAX_PII_PLACEHOLDER_CODE_UNITS = 128;

/** A located PII hit. `value` stays in-process for rewriting and sealing and is never emitted. */
export interface PiiMatch {
  readonly kind: PiiKind;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/** A reversible token: an opaque placeholder plus an authenticated field-crypto envelope. */
export interface PiiToken {
  readonly placeholder: string;
  readonly kind: PiiKind;
  readonly sealed: string;
}

export function assertBoundedGuardText(text: string): void {
  if (text.length > MAX_GUARD_TEXT_CODE_UNITS) {
    throw new RangeError(
      `guardrails: text exceeds ${MAX_GUARD_TEXT_CODE_UNITS} code units`,
    );
  }
}

export function assertBoundedPiiMatches(
  text: string,
  matches: readonly PiiMatch[],
): void {
  assertBoundedGuardText(text);
  if (matches.length > MAX_PII_MATCHES) {
    throw new RangeError(
      `guardrails: PII match count exceeds ${MAX_PII_MATCHES}`,
    );
  }
  let totalValueCodeUnits = 0;
  for (const match of matches) {
    if (
      !Number.isInteger(match.start) ||
      !Number.isInteger(match.end) ||
      match.start < 0 ||
      match.end < match.start ||
      match.end > text.length
    ) {
      throw new RangeError("guardrails: invalid PII match span");
    }
    totalValueCodeUnits += match.value.length;
    if (totalValueCodeUnits > MAX_GUARD_TEXT_CODE_UNITS) {
      throw new RangeError(
        `guardrails: PII match values exceed ${MAX_GUARD_TEXT_CODE_UNITS} code units`,
      );
    }
  }
}

export function assertBoundedPiiTokens(tokens: readonly PiiToken[]): void {
  if (tokens.length > MAX_PII_TOKENS) {
    throw new RangeError(
      `guardrails: PII token count exceeds ${MAX_PII_TOKENS}`,
    );
  }
  let totalEnvelopeCodeUnits = 0;
  for (const token of tokens) {
    if (
      token.placeholder.length === 0 ||
      token.placeholder.length > MAX_PII_PLACEHOLDER_CODE_UNITS
    ) {
      throw new RangeError("guardrails: invalid PII token placeholder length");
    }
    if (token.sealed.length > MAX_PII_ENVELOPE_CODE_UNITS) {
      throw new RangeError(
        `guardrails: PII envelope exceeds ${MAX_PII_ENVELOPE_CODE_UNITS} code units`,
      );
    }
    totalEnvelopeCodeUnits += token.sealed.length;
    if (totalEnvelopeCodeUnits > MAX_PII_TOTAL_ENVELOPE_CODE_UNITS) {
      throw new RangeError(
        `guardrails: total PII envelope input exceeds ${MAX_PII_TOTAL_ENVELOPE_CODE_UNITS} code units`,
      );
    }
  }
}

/**
 * The random part of the placeholders of ONE text. A conversation has several texts, and each starts to
 * count at 0: without this part the first email of every message has the same placeholder, and the answer
 * gets the address of somebody else.
 */
export function newPlaceholderTag(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** Refuse tokens of which two different ones share a placeholder: nobody knows which one is meant. */
export function assertDistinctPlaceholders(tokens: readonly PiiToken[]): void {
  const sealed = new Map<string, string>();
  for (const token of tokens) {
    const other = sealed.get(token.placeholder);
    if (other !== undefined && other !== token.sealed) {
      throw new RangeError(
        "guardrails: two PII tokens share one placeholder, so the text cannot be restored",
      );
    }
    sealed.set(token.placeholder, token.sealed);
  }
}

/** Replace a restored token only after proving the resulting string stays under the text ceiling. */
export function replacePiiPlaceholderBounded(
  text: string,
  placeholder: string,
  plaintext: string,
): string {
  assertBoundedGuardText(text);
  assertBoundedGuardText(plaintext);
  if (
    placeholder.length === 0 ||
    placeholder.length > MAX_PII_PLACEHOLDER_CODE_UNITS
  ) {
    throw new RangeError("guardrails: invalid PII token placeholder length");
  }
  let occurrences = 0;
  let cursor = 0;
  while (true) {
    const found = text.indexOf(placeholder, cursor);
    if (found === -1) break;
    occurrences += 1;
    cursor = found + placeholder.length;
  }
  const growthPerOccurrence = plaintext.length - placeholder.length;
  if (
    growthPerOccurrence > 0 &&
    occurrences >
      Math.floor(
        (MAX_GUARD_TEXT_CODE_UNITS - text.length) / growthPerOccurrence,
      )
  ) {
    throw new RangeError(
      `guardrails: restored text exceeds ${MAX_GUARD_TEXT_CODE_UNITS} code units`,
    );
  }
  return text.split(placeholder).join(plaintext);
}

function luhnValid(candidate: string): boolean {
  const digits = candidate.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Where a piece of PII starts and ends in the text. */
type Span = readonly [start: number, end: number];

function* matchSpans(text: string, pattern: RegExp): Generator<Span> {
  for (const match of text.matchAll(pattern)) {
    yield [match.index, match.index + match[0].length];
  }
}

const EMAIL_DOMAIN = /@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/;

/**
 * Find the `@` and its domain, then read the part before it backwards. One pattern for the whole address
 * would start again at every character of a long word, which takes quadratic time.
 */
function* emailSpans(text: string): Generator<Span> {
  let previousEnd = 0;
  for (const [at, end] of matchSpans(text, EMAIL_DOMAIN)) {
    let start = at;
    while (
      start > previousEnd &&
      EMAIL_LOCAL_CHAR.test(text.charAt(start - 1))
    ) {
      start -= 1;
    }
    if (start === at) continue;
    previousEnd = end;
    yield [start, end];
  }
}

/** A run of 13 or more digits, single spaces and dashes between them allowed. */
const CARD_RUN = /\d(?:[ -]?\d){12,}/g;
/** Prefix and length of the common card schemes. */
const CARD_NUMBER =
  /^(?:4(?:\d{12}|\d{15}|\d{18})|5[1-5]\d{14}|2[2-7]\d{14}|3[47]\d{13}|3[068]\d{12}|35\d{14}|6\d{15,18})$/;

/**
 * A run that passes the Luhn check as a whole is a card number. Otherwise the run may hold one next to
 * other digits (an expiry date, an amount), so every sequence of whole digit groups is tried; there the
 * number also has to look like a known scheme, because one in ten numbers passes Luhn by chance.
 */
function* cardSpans(text: string): Generator<Span> {
  for (const [runStart, runEnd] of matchSpans(text, CARD_RUN)) {
    if (luhnValid(text.slice(runStart, runEnd))) {
      yield [runStart, runEnd];
      continue;
    }
    const groups = [...text.slice(runStart, runEnd).matchAll(/\d+/g)];
    for (let first = 0; first < groups.length; first += 1) {
      let digits = "";
      let found = -1;
      for (let last = first; last < groups.length; last += 1) {
        digits += groups[last]?.[0] ?? "";
        if (digits.length > 19) break;
        if (CARD_NUMBER.test(digits) && luhnValid(digits)) found = last;
      }
      const from = groups[first];
      const to = groups[found];
      if (from === undefined || to === undefined) continue;
      yield [runStart + from.index, runStart + to.index + to[0].length];
      first = found;
    }
  }
}

const DETECTORS: readonly {
  readonly kind: PiiKind;
  readonly find: (text: string) => Iterable<Span>;
}[] = [
  { kind: "email", find: emailSpans },
  { kind: "ssn", find: (text) => matchSpans(text, /\b\d{3}-\d{2}-\d{4}\b/g) },
  {
    kind: "phone",
    find: (text) =>
      matchSpans(
        text,
        /(?:\+?1[\s.-]?)?\(?\d{3}(?:\)[\s.-]?|[\s.-])\d{3}[\s.-]\d{4}\b/g,
      ),
  },
  { kind: "credit_card", find: cardSpans },
];

/**
 * Detect PII and resolve overlaps by start, longest span, then kind. Of a hit that overlaps the one
 * before it, the part behind that one is kept, so no detected character is left in the text.
 */
export function detectPii(text: string): PiiMatch[] {
  assertBoundedGuardText(text);
  const all: { kind: PiiKind; start: number; end: number }[] = [];
  for (const { kind, find } of DETECTORS) {
    for (const [start, end] of find(text)) {
      if (all.length >= MAX_PII_MATCHES) {
        throw new RangeError(
          `guardrails: PII match count exceeds ${MAX_PII_MATCHES}`,
        );
      }
      all.push({ kind, start, end });
    }
  }
  all.sort(
    (a, b) =>
      a.start - b.start ||
      b.end - b.start - (a.end - a.start) ||
      a.kind.localeCompare(b.kind),
  );
  const resolved: PiiMatch[] = [];
  let lastEnd = 0;
  for (const { kind, start: found, end } of all) {
    if (end <= lastEnd) continue;
    const start = Math.max(found, lastEnd);
    resolved.push({ kind, value: text.slice(start, end), start, end });
    lastEnd = end;
  }
  return resolved;
}

/** Internal shared rewrite leaf. Callers must pass the ordered matches returned by `detectPii`. */
export function rewritePii(
  text: string,
  matches: readonly PiiMatch[],
  replace: (match: PiiMatch, index: number) => string,
): string {
  assertBoundedPiiMatches(text, matches);
  let output = "";
  let last = 0;
  matches.forEach((match, index) => {
    output += text.slice(last, match.start) + replace(match, index);
    last = match.end;
  });
  return output + text.slice(last);
}

/** Irreversibly replace each PII value with its class marker. */
export function maskPii(
  text: string,
  matches: readonly PiiMatch[] = detectPii(text),
): string {
  return rewritePii(text, matches, (match) => `[${match.kind.toUpperCase()}]`);
}
