// Test fixture for the import-boundary rule: a base package that reaches a provider SDK directly.
// The rule must report it. Never imported by product code.
import { createOpenAI } from "@ai-sdk/openai";

export const client = createOpenAI({ apiKey: "fixture-only" });
