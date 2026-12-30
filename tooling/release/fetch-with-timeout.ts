/**
 * `fetch` that gives up when the whole answer is not there in time, also when it stops halfway. It is here,
 * because the release scripts import no code of a package.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await fetch(url, { ...init, signal: controller.signal });
    const { status, ok } = answer;
    return { status, ok, text: await answer.text() };
  } finally {
    clearTimeout(timer);
  }
}
