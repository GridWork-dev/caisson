// Per-call, per-tenant PII tokenization and restoration for the gateway (`infer` / `inferStream`).
//
// `@caisson-sh/guardrails`'s `tokenizePii` numbers placeholders from 0 on every single call. Calling
// it message-by-message in a multi-message conversation collides `[[PII:email:0]]` across messages
// and swaps one person's value for another's on restoration. This session keeps one monotonic index
// across all messages in a call, scopes every placeholder to a fresh per-call opaque id bound to
// `(accountId, callId)` via authenticated field-crypto AAD, leaves unknown/invented placeholders
// untouched, never re-scans restored text, and supports streaming detokenization across split chunks.
import { createHmac, randomBytes } from "node:crypto";
import { openField, sealField } from "@caisson-sh/field-crypto";
import type { FieldCryptoContext } from "@caisson-sh/field-crypto";
import {
  PII_COLUMN_CONTEXT,
  detectPii,
  guardInput,
} from "@caisson-sh/guardrails";
import type {
  GuardPolicy,
  GuardRuntime,
  PiiKind,
} from "@caisson-sh/guardrails";
import { ConfigError } from "@caisson-sh/kernel";
import type { RenderedMessage } from "@caisson-sh/prompt-registry";

const PLACEHOLDER_PREFIX = "[[PII:";
const PLACEHOLDER_SUFFIX = "]]";
const MAX_GUARD_TEXT_CODE_UNITS = 100_000;
const MAX_PII_TOKENS = 1_024;

interface ScopedPiiToken {
  readonly placeholder: string;
  readonly kind: PiiKind;
  readonly sealed: string;
}

export interface StreamPiiRestorer {
  push(chunk: string): string;
  flush(): string;
}

export interface PiiSession {
  readonly hasTokens: boolean;
  restore(text: string): string;
  createStreamRestorer(): StreamPiiRestorer;
}

export interface GuardedMessagesResult {
  readonly messages: RenderedMessage[];
  readonly piiSession: PiiSession;
}

const NOOP_STREAM_RESTORER: StreamPiiRestorer = {
  push: (chunk: string): string => chunk,
  flush: (): string => "",
};

const NOOP_PII_SESSION: PiiSession = {
  hasTokens: false,
  restore: (text: string): string => text,
  createStreamRestorer: (): StreamPiiRestorer => NOOP_STREAM_RESTORER,
};

function generateCallScopeId(
  accountId: string,
  callId: string,
  messages: readonly RenderedMessage[],
): string {
  while (true) {
    const scopeId = createHmac("sha256", randomBytes(32))
      .update(`${accountId}\0${callId}`)
      .digest("hex")
      .slice(0, 16);
    if (!messages.some((m) => m.content.includes(scopeId))) {
      return scopeId;
    }
  }
}

/** Longest trailing suffix of `text` that is a non-empty strict prefix of `PLACEHOLDER_PREFIX`. */
function trailingPrefixLength(text: string): number {
  const maxCheck = Math.min(text.length, PLACEHOLDER_PREFIX.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (text.endsWith(PLACEHOLDER_PREFIX.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function createActivePiiSession(
  tokensByPlaceholder: ReadonlyMap<string, ScopedPiiToken>,
  ctx: FieldCryptoContext,
  aadColumn: string,
): PiiSession {
  if (tokensByPlaceholder.size === 0) return NOOP_PII_SESSION;

  let maxPlaceholderLen = 0;
  for (const key of tokensByPlaceholder.keys()) {
    if (key.length > maxPlaceholderLen) maxPlaceholderLen = key.length;
  }

  const decryptedCache = new Map<string, string>();
  const resolvePlaceholder = (placeholder: string): string | undefined => {
    const token = tokensByPlaceholder.get(placeholder);
    if (token === undefined) return undefined;
    const cached = decryptedCache.get(placeholder);
    if (cached !== undefined) return cached;
    const plaintext = openField(ctx, aadColumn, token.sealed);
    if (plaintext.length > MAX_GUARD_TEXT_CODE_UNITS) {
      throw new RangeError(
        `guardrails: text exceeds ${MAX_GUARD_TEXT_CODE_UNITS} code units`,
      );
    }
    decryptedCache.set(placeholder, plaintext);
    return plaintext;
  };

  const isPrefixOfKnownPlaceholder = (candidate: string): boolean => {
    if (candidate.length >= maxPlaceholderLen) return false;
    for (const key of tokensByPlaceholder.keys()) {
      if (key.startsWith(candidate)) return true;
    }
    return false;
  };

  const createStreamRestorer = (): StreamPiiRestorer => {
    let pending = "";

    const appendOutput = (out: string[], piece: string): void => {
      if (piece.length === 0) return;
      out.push(piece);
    };

    return {
      push(chunk: string): string {
        if (chunk.length === 0) return "";
        pending += chunk;
        const out: string[] = [];

        while (pending.length > 0) {
          const start = pending.indexOf(PLACEHOLDER_PREFIX);
          if (start === -1) {
            const keep = trailingPrefixLength(pending);
            const emitLen = pending.length - keep;
            if (emitLen > 0) {
              appendOutput(out, pending.slice(0, emitLen));
              pending = pending.slice(emitLen);
            }
            break;
          }

          if (start > 0) {
            appendOutput(out, pending.slice(0, start));
            pending = pending.slice(start);
          }

          const close = pending.indexOf(
            PLACEHOLDER_SUFFIX,
            PLACEHOLDER_PREFIX.length,
          );
          const nextOpen = pending.indexOf(
            PLACEHOLDER_PREFIX,
            PLACEHOLDER_PREFIX.length,
          );

          if (nextOpen !== -1 && (close === -1 || nextOpen < close)) {
            appendOutput(out, pending.slice(0, nextOpen));
            pending = pending.slice(nextOpen);
            continue;
          }

          if (close !== -1) {
            const end = close + PLACEHOLDER_SUFFIX.length;
            const candidate = pending.slice(0, end);
            const restored = resolvePlaceholder(candidate);
            appendOutput(out, restored ?? candidate);
            pending = pending.slice(end);
            continue;
          }

          // `pending` starts with `[[PII:` and has no closing `]]` yet.
          if (
            pending.length <= MAX_GUARD_TEXT_CODE_UNITS &&
            isPrefixOfKnownPlaceholder(pending)
          ) {
            break;
          }

          // Cannot match any valid placeholder in this call; advance past the leading `[` and keep
          // scanning so any later `[[PII:` (or trailing `[` prefix) inside `pending` is still caught.
          appendOutput(out, pending.slice(0, 1));
          pending = pending.slice(1);
        }

        return out.join("");
      },

      flush(): string {
        if (pending.length === 0) return "";
        const rest = pending;
        pending = "";
        return rest;
      },
    };
  };

  return {
    hasTokens: true,
    restore(text: string): string {
      const restorer = createStreamRestorer();
      return restorer.push(text) + restorer.flush();
    },
    createStreamRestorer,
  };
}

/**
 * Moderate and PII-redact all messages in one call. Enforces tenant binding against `accountId`,
 * runs moderation through `@caisson-sh/guardrails` for every message, and in `tokenize` mode assigns
 * call-scoped, company-bound placeholders that never collide across messages, calls, or tenants.
 */
export async function guardAndTokenizeMessages(
  messages: readonly RenderedMessage[],
  policy: GuardPolicy,
  runtime: GuardRuntime,
  accountId: string,
  callId: string,
): Promise<GuardedMessagesResult> {
  if (runtime.tenantId !== accountId) {
    throw new ConfigError(
      "ai-kit: guard runtime tenantId does not match accountId",
    );
  }
  if (policy.pii?.ctx !== undefined && policy.pii.ctx.tenantId !== accountId) {
    throw new ConfigError(
      "ai-kit: PII field-crypto context is bound to a different tenant than accountId",
    );
  }

  if (policy.pii?.mode !== "tokenize") {
    const guarded: RenderedMessage[] = [];
    for (const m of messages) {
      const out = await guardInput(m.content, policy, runtime);
      guarded.push({ role: m.role, content: out.text });
    }
    return { messages: guarded, piiSession: NOOP_PII_SESSION };
  }

  const ctx = policy.pii.ctx;
  if (ctx === undefined) {
    throw new ConfigError(
      "guardrails: PII tokenize mode requires a field-crypto context",
    );
  }

  const moderationOnlyPolicy: GuardPolicy = { ...policy, pii: null };
  const scopeId = generateCallScopeId(accountId, callId, messages);
  const aadColumn = `${PII_COLUMN_CONTEXT}:${scopeId}`;
  const tokensByPlaceholder = new Map<string, ScopedPiiToken>();
  const placeholderByKey = new Map<string, string>();
  const guarded: RenderedMessage[] = [];
  let nextIndex = 0;

  for (const m of messages) {
    await guardInput(m.content, moderationOnlyPolicy, runtime);
    const matches = detectPii(m.content);
    if (matches.length === 0) {
      guarded.push({ role: m.role, content: m.content });
      continue;
    }

    let rewritten = "";
    let cursor = 0;
    for (const match of matches) {
      const valueKey = `${match.kind}\0${match.value}`;
      let placeholder = placeholderByKey.get(valueKey);
      if (placeholder === undefined) {
        if (nextIndex >= MAX_PII_TOKENS) {
          throw new RangeError(
            `guardrails: PII token count exceeds ${MAX_PII_TOKENS}`,
          );
        }
        placeholder = `${PLACEHOLDER_PREFIX}${match.kind}:${scopeId}:${nextIndex}${PLACEHOLDER_SUFFIX}`;
        nextIndex += 1;
        placeholderByKey.set(valueKey, placeholder);
        tokensByPlaceholder.set(placeholder, {
          placeholder,
          kind: match.kind,
          sealed: sealField(ctx, aadColumn, match.value),
        });
      }
      rewritten += m.content.slice(cursor, match.start) + placeholder;
      cursor = match.end;
    }
    rewritten += m.content.slice(cursor);
    guarded.push({ role: m.role, content: rewritten });
  }

  return {
    messages: guarded,
    piiSession: createActivePiiSession(tokensByPlaceholder, ctx, aadColumn),
  };
}
