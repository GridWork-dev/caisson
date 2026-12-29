import { fetchWithTimeout } from "../../packages/kernel/src/fetch.ts";

export interface GitHub {
  api: string;
  /** owner/name */
  repository: string;
  /** The short-lived token of the job. It only raises the limit on public questions. */
  token: string;
}

/** A value that GitHub sets for every job. */
export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
}

export function thisRepository(): GitHub {
  return {
    api: need("GITHUB_API_URL"),
    repository: need("GITHUB_REPOSITORY"),
    token: need("GITHUB_TOKEN"),
  };
}

/** Read from GitHub. `undefined`: there is no such page. */
export async function askGitHub(
  { api, repository, token }: GitHub,
  page: string,
): Promise<unknown> {
  const response = await fetchWithTimeout(
    `${api}/repos/${repository}/${page}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "cache-control": "no-cache",
      },
    },
    { timeoutMs: 15_000 },
  );
  if (response.status === 404) return undefined;
  if (!response.ok)
    throw new Error(`GitHub answered ${response.status} for ${page}`);
  return response.json();
}

/**
 * The stop switch: the release workflow itself. GitHub starts nothing while it is disabled, but it lets
 * a run go on that has started. So this is read again before each package. Everything but the word
 * `active` means stop, also no answer.
 */
export async function whyStopped(github: GitHub): Promise<string | undefined> {
  try {
    const page = "actions/workflows/release.yml";
    const workflow = (await askGitHub(github, page)) as
      | { state?: string }
      | undefined;
    if (workflow?.state === "active") return undefined;
    return `Publishing is switched off: the release workflow is ${workflow?.state ?? "not there"}.`;
  } catch (error) {
    return `The stop switch could not be read, so nothing goes out: ${String(error)}`;
  }
}
