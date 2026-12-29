// The import boundaries, in one place. Two tools read this file: oxlint's no-restricted-imports
// (static; a test keeps its list equal to this one) and dependency-cruiser (.dependency-cruiser.cjs,
// which follows the real module graph). CommonJS without imports, so both can load it unbuilt.
"use strict";

/** Prohibited provider SDKs. Keep current — a stale denylist is a hole. */
const PROVIDER_SDKS = [
  // OpenAI + Azure
  "openai",
  "@azure/openai",
  // Anthropic (incl. cloud-vendor SDKs)
  "@anthropic-ai/sdk",
  "@anthropic-ai/bedrock",
  "@anthropic-ai/vertex-sdk",
  // Google Gemini — @google/genai is the current GA SDK; generative-ai is deprecated (both banned)
  "@google/genai",
  "@google/generative-ai",
  // AWS Bedrock
  "@aws-sdk/client-bedrock-runtime",
  // Others
  "@mistralai/mistralai",
  "cohere-ai",
  "groq-sdk",
  "replicate",
  "together-ai",
  "ollama",
  // Vercel AI SDK. Only @caisson-sh/ai-config and @caisson-sh/ai-kit may import it; every other
  // package goes through `infer()` in ai-kit, so the SDK behind it can be swapped.
  "ai",
  "@ai-sdk/openai",
  "@ai-sdk/openai-compatible",
  "@ai-sdk/anthropic",
  "@ai-sdk/google",
  "@ai-sdk/openrouter",
  "@ai-sdk/amazon-bedrock",
  "@ai-sdk/azure",
];

/** node_modules path regex covering exactly PROVIDER_SDKS. `ai` is trailing-slash-anchored so it
 *  matches `node_modules/ai/…` but never `airtable`/`ai-*` siblings. */
const PROVIDER_SDK_RE = `node_modules/(${PROVIDER_SDKS.map((name) =>
  name === "ai" ? "ai/" : name,
).join("|")})`;

/**
 * Composition-package workspace DIRS under `packages/` — the graph layer's isolation + down-only
 * targets. Each composes base packages into a larger kit; nothing else may depend on one, and none
 * may depend on another.
 */
const BUNDLE_META_DIRS = ["compliance", "ai-kit", "agent-dev"];

module.exports = {
  PROVIDER_SDKS,
  PROVIDER_SDK_RE,
  BUNDLE_META_DIRS,
};
