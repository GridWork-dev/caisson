# Changelog of @caisson-sh/rate-limit

## 0.3.1 (not released yet)

- Fix `createRateLimitHook` letting every call through when your own `now` returns fractions, such as
  `performance.now()`: Postgres refused the number, and the hook allows a call on a database error. The time
  is now cut to whole milliseconds. Affected: only apps that pass such a `now`.

  What to do: nothing.

## 0.3.0

Security release with two breaking changes. `TokenBucketLimiter` needs no change.

### BREAKING

- **`createRateLimitHook` refuses calls when no database connection can be opened in time.** Before, it let every call through on any database error, so many calls at once could use up the connections and get past the limit. It now throws `RateLimitError` (HTTP status 429, with `retryAfterMs: 1000` in `details`) when `pg` reports `timeout exceeded when trying to connect` or `Connection terminated due to connection timeout`. Callers who are still under their limit are refused too while the connection pool is full or the database is slow or cannot be reached. Other database errors, such as a refused connection or a failed query, still let the call through. All of them are reported to `onStoreError`. What to do: make your pool large enough, check `connectionTimeoutMillis`, and let clients try again after a 429.
- **Wrong settings throw at start.** `capacity`, `refillAmount` and `refillIntervalMs` must be whole numbers from 1 to 2,147,483,647. Anything else throws `ConfigError` when you call `createRateLimitHook`. Before, such a setting switched the limit off without a word. What to do: check your settings. The longest interval is a little under 25 days, so 30 days in milliseconds is too much. `checkRateLimit`, called directly, does not check them: a wrong setting then fails with the error of the database, for example one that names `rate_limit_capacity_pos`.

### Fixed

- Many different addresses could push the count for `checkGlobal` out of memory, and the shared limit started again from zero. It now stays until its time window ends. Affected: users of `TokenBucketLimiter`. What to do: update.

Earlier versions: see the changelog inside the package on npm.
