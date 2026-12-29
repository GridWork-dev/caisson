// @caisson-sh/agent-trajectory/usage — the usage-adapter surface (folded in from the retired
// @caisson-sh/agent-usage package): price normalization + the Codex rollout adapter, composing with
// the package's own Claude adapter so an adopter gets one surface for "turn a real transcript into
// priced trajectory events" regardless of engine: `priceUsage(parseClaudeTranscript(jsonl,
// opts).events)` and `priceUsage(parseCodexRollout(jsonl, opts).events)` are the same one-line
// composition.
export { resolveModelAlias, type PriceBookAlias } from "./alias-map.ts";
export { priceUsage, type PriceUsageOptions } from "./normalize.ts";
export {
  parseCodexRollout,
  type ParseCodexRolloutOptions,
  type CodexRolloutParseResult,
} from "./adapters/codex-rollout.ts";

// Re-exported, byte-stable: the trajectory contract owns this adapter and its schema; the usage
// surface only adds price normalization on top.
export {
  parseClaudeTranscript,
  type ParseClaudeTranscriptOptions,
  type ClaudeTranscriptParseResult,
} from "../browser.ts";
