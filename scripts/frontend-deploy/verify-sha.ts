// Only a commit in the history of the Frontend dev branch may be deployed.

import { parseCli, requiredString } from "../performance/common.ts";
import { assertSha, FRONTEND_BRANCH, FRONTEND_REPOSITORY, runDeployScript } from "./common.ts";
import type { Deps, GitHubApi } from "./common.ts";

export async function verifySha(github: GitHubApi, sha: string): Promise<void> {
  assertSha(sha);
  // Comparing dev...sha: "identical" is the tip of dev, "behind" is an earlier commit of dev.
  const comparison = await github.request(
    "GET",
    `/repos/${FRONTEND_REPOSITORY}/compare/${FRONTEND_BRANCH}...${sha}?per_page=1`,
  );
  if (comparison.status !== "identical" && comparison.status !== "behind") {
    throw new Error(
      `${sha} is not in the history of ${FRONTEND_REPOSITORY} ${FRONTEND_BRANCH} (compare status: ${comparison.status})`,
    );
  }
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { sha: requiredString });
  await verifySha(deps.github, args.sha);
  console.log(`verified: ${args.sha} is in ${FRONTEND_BRANCH}`);
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
