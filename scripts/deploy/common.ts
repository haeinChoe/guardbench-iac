// Shared helpers used across component deploy scripts: SHA validation, GitHub API access,
// and GitHub Actions step outputs.

import { appendFileSync } from "node:fs";

export function assertSha(sha: string): string {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`sha must be 40 lowercase hexadecimal characters, got '${sha}'`);
  }
  return sha;
}

export interface GitHubApi {
  request(method: "GET" | "POST", path: string, body?: unknown): Promise<any>;
}

export function githubApi(token: string | undefined, baseUrl = "https://api.github.com"): GitHubApi {
  return {
    async request(method, path, body) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`GitHub ${method} ${path} returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
      }
      return response.json();
    },
  };
}

/** Set a step output when running in GitHub Actions. */
export function setOutput(env: Record<string, string | undefined>, name: string, value: string): void {
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}
