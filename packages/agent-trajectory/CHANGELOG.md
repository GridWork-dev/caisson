# Changelog of @caisson-sh/agent-trajectory

## 0.7.0 (not released yet)

- Fix Claude and Codex token counting, pricing aliases, and trajectory store copies and retries.
- `parseClaudeTranscript` emits one usage event per `message.id` instead of counting every repeated line, and includes `cache_creation_input_tokens` in `inputTokens` (also returned as `cacheCreationInputTokens`). Runs already stored keep their earlier totals, and importing the same transcript again under the same ids throws `ConflictError`.
- `parseCodexRollout` skips repeated `token_count` lines whose `total_token_usage` has not changed without counting them as malformed.
- `priceUsage` adds the `claude-sonnet-4-5-20250929` alias and leaves `priceBookVersion` unset when you pass a custom price book.
- `claimResume` refuses finished runs; `append` compares events independent of `jsonb` key order; in-memory `read()` returns deep-cloned events.

What to do:

- To correct the token totals of an old Claude or Codex run, import its transcript again under a new `runId`.
- If you pass your own `book` to `priceUsage`, pass its version as `priceBookVersion` too. Otherwise the event has none.

Earlier versions: see the changelog inside the package on npm.
