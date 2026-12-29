# Changelog of @caisson-sh/kernel

## 0.11.0 (not released yet)

- New: `isMainModule` in `@caisson-sh/kernel/node` tells whether a file was started directly. It also works on Node versions without `import.meta.main` (before 22.18, and 24.0 to 24.1).
- Fix credentials staying visible when they stand in a property name, such as a map keyed by connection
  string or API key. `redactValue`, `scrubDeep` and `redactEvent` now scrub names like any other text, and so
  do `PayloadViewer` (tree, raw view and copy) and the masked `diffJson`. Whether a value is hidden still
  depends on the name as it was. If two names look the same afterwards, the later ones get a number, such as
  `[REDACTED] (2)`, so no field is lost.

  `scrubForEgress` also knows Slack webhook addresses. `@caisson-sh/kernel/redact` exports `shownKeys`: the
  names of an object's fields as they may be shown.

  What to do: nothing, unless your code reads a redacted object by a name that has a credential in it.

## 0.10.2

Security release. Please update. Your calls stay as they are.

**If you also use other `@caisson-sh` packages,** look at `npm ls @caisson-sh/kernel` after the update. Packages without a new version still bring kernel 0.10.1, with the defects below, and the money types of two kernels do not fit together. Add this to your `package.json`, so that all of them use the fixed one:

```json
{ "overrides": { "@caisson-sh/kernel": "0.10.2" } }
```

### Secrets that stayed in the text

- `scrubForEgress` skipped a secret when another `key=value` came before it on the line, when it stood in JSON, or after a colon without a space. It also missed cookies, passphrases, PGP private keys, Redis passwords and the keys of GitHub Apps, GitLab, npm, Slack, Stripe and Google. Affected: everyone who scrubs text, logs or events before sending them. What to do: update, and replace secrets that may already be in your logs.
- Event text was only cleaned by field name, so a password inside a message was sent. Affected: users of the event sinks. What to do: update.
- Fields such as `DBPassword`, `APISecret` and `IDToken` were not recognized as secret. What to do: update.
- In the other direction, ports, image versions, type names and token counts such as `max_tokens=1024` are no longer cut out.

### Addresses that got through

- `assertSafePublicUrl` and `ssrfGuardedFetch` accepted some spellings of private addresses, such as IPv6 forms that contain a private IPv4 address, `sub.localhost`, `localhost.` and multicast. Affected: servers that fetch an address typed in by a user. What to do: update. Addresses reserved for documentation, such as `192.0.2.1`, are refused too. Public addresses work as before. The check does not stop a DNS server that changes its answer before the connection. Use a network firewall for that.

### Checks that passed when they should not

- The hash of a log entry left out a key named `__proto__`, so someone could add one later and `verifyChain` still said valid. What to do: update. Hashes of all other data stay the same. If you stored entries that contain this key, hash them again from the original.
- `verifyAllowlisted` accepted an empty name when the list came from an unset setting. What to do: update.

### Also fixed

- When an app had two copies of the kernel, `toErrorResponse` answered an error of the other copy with 500 instead of, say, 401. It now knows the errors of all `@caisson-sh` packages from every copy.
- Dates, errors, maps and sets became `{}` when an object was scrubbed. Their content is now kept.
- The event sinks removed plain token counts and the session id. They are now kept.
- `fetchWithTimeout` ignored the abort signal of a `Request`.
- Very long texts and host names no longer hold up the process.
- The text in an evidence pack named the wrong place to get the checking tool. It is `@caisson-sh/verify-pack` on npm.

Earlier versions: see the changelog inside the package on npm.
