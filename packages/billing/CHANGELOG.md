# Changelog of @caisson-sh/billing

## 0.6.12 (not released yet)

- Fix the Stripe, Paddle and Polar `verify` functions accepting a signature of any age when `toleranceSec` is
  not a number, for example from an environment variable that is not set. They now refuse it.

  What to do: if you set `toleranceSec` from a variable, check that it has a value.

- Fix real Polar webhooks being refused when the endpoint's secret was made before 8 September 2026. Polar
  signs with another form of the key there, and both forms are accepted now.

  What to do: pass the `whsec_…` secret as Polar shows it. If you converted it to base64 yourself, that keeps
  working.

## 0.6.11

Security release. Please update. It also uses the fixed `@caisson-sh/kernel`.

### Fixed

- All four functions that check a webhook accepted an empty secret. With a missing setting, anyone could forge a webhook. They now throw `ConfigError`. For Polar this includes a secret that is only `whsec_`. What to do: set the secret. If it was missing, check the payments you accepted in that time with your provider.

Earlier versions: see the changelog inside the package on npm.
