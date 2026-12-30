import { fetchWithTimeout } from "./fetch-with-timeout.ts";

export const REGISTRY = "https://registry.npmjs.org";

/** The registry's page for one version. npm answers this one without a cache. */
export function versionPage(name: string, version: string): string {
  return `${name.replace("/", "%2f")}/${version}`;
}

/** Read a public page of the registry. `undefined`: npm says that there is no such page. */
export async function askNpm(
  page: string,
  registry = REGISTRY,
  timeoutMs = 15_000,
): Promise<unknown> {
  const response = await fetchWithTimeout(
    `${registry}/${page}`,
    { headers: { accept: "application/json", "cache-control": "no-cache" } },
    timeoutMs,
  );
  if (response.status === 404) return undefined;
  if (!response.ok)
    throw new Error(`npm answered ${response.status} for ${page}`);
  return JSON.parse(response.text) as unknown;
}
