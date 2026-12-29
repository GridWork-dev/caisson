# Changelog of @caisson-sh/observability

## 0.4.0 (not released yet)

- Traces could contain full addresses with their query, texts of errors, bearer tokens in lists of headers, and encoded ids. Only cleaned paths stay, and the rest is masked. Affected: everyone who exports traces. What to do: update, and look at what your provider has stored.
- Host name, user name and command line are no longer added to every trace. What to do: set the attributes you want in `OTEL_RESOURCE_ATTRIBUTES`.
- It no longer starts an exporter for metrics on its own. It exports traces and logs. What to do: if you used those metrics, set up a metric reader yourself.
- `scrubPath` now checks a path segment for the email shape in linear time. A long segment with many
  dots that was almost an email address used to take quadratic time. The same segments are replaced
  with `:id` as before.

Earlier versions: see the changelog inside the package on npm.
