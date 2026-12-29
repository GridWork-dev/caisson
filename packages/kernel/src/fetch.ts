// `fetchWithTimeout`. The native `AbortSignal.timeout()` helper is forbidden on Bun; use an
// explicit AbortController. Every outbound fetch in the library routes through this.

export interface FetchTimeoutOptions {
  /**
   * How long to wait, in milliseconds, for the answer to begin. Default 10s. The body has no limit, because
   * a stream may take long. To limit it too, abort a `signal` of your own: it counts until the body is read.
   */
  timeoutMs?: number;
}

export async function fetchWithTimeout(
  input: string | URL | Request,
  init: RequestInit = {},
  { timeoutMs = 10_000 }: FetchTimeoutOptions = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  // Merge (not replace) any caller-supplied signal — e.g. the AI SDK's stream-cancellation signal —
  // with the timeout, so caller-initiated abort still tears down the connection. AbortSignal.any is the
  // combinator (only AbortSignal.timeout() is the Bun-forbidden helper, per the header).
  // As in `fetch`, the signal of a Request counts unless `init` has its own.
  const callerSignal =
    init.signal ?? (input instanceof Request ? input.signal : null);
  const signal =
    callerSignal !== null
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
  try {
    return await fetch(input, { ...init, signal });
  } finally {
    clearTimeout(timer);
  }
}
