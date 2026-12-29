# Changelog of @caisson-sh/guardrails

## 0.5.3

Security release. Please update. Your calls stay as they are, but more text is masked or blocked.

### Fixed

- **In a chat, an answer could be restored with the data of the wrong person.** The placeholders of every text started at 0, so the first email address of two messages had the same one. Each text now has placeholders of its own, such as `[[PII:email:1f3a90c2:0]]`, and `detokenizePii` throws `RangeError` if two tokens share one. Affected: users of `tokenizePii` with more than one text. What to do: update. If your own code or prompt looks for the old form `[[PII:email:0]]`, change it. Texts you stored earlier can still be restored, each with its own tokens.
- A card number next to other digits, such as its expiry date, was not found and reached the model. The same for phone numbers written `(202)555-0100`. Affected: everyone who uses `pii`. What to do: update.
- A secret in JSON, after another `key=value`, or after a colon without a space was not blocked. The keys of GitLab, npm, Slack, Stripe and Google were not known. What to do: update, and expect a few more blocked texts.
- When two findings overlapped, a part of the second one stayed in the text.
- One very long word held up the process for seconds. It no longer does.
- A `timeoutMs` that a timer cannot wait, such as `Infinity`, made every check time out at once, and with `failOpen` every text passed. It now throws `ConfigError`.
- A blocked text could end in a validation error instead of a `GuardrailError` when its id or policy name was unusual.
- `assertClaimAllowed` accepted infinite and negative measurements, and `evaluateFtc4P` missed phrases with a curly apostrophe.

Earlier versions: see the changelog inside the package on npm.
