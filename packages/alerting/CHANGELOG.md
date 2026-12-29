# Changelog of @caisson-sh/alerting

## 0.4.0 (not released yet)

- Breaking: An empty set of channels or a send without a successful channel yields `failed`. Errors omit provider text, Slack and Discord escape special text, and Telegram limits the composed message. Each channel has a 30-second default wait limit and a timeout does not cancel the send. Set `deliveryTimeoutMs` in the dependencies of `processAlert` to change the limit. Apply migration 0003 before upgrading Postgres writers, handle the new outcome, and check for delivery before retrying a timed-out send.
- Trailing slashes on `botApiUrl` of the Telegram channel are trimmed in linear time.

Earlier versions: see the changelog inside the package on npm.
