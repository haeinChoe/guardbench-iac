// Only a commit in the history of the Frontend dev branch may be deployed.

import { verifySha as verifyCommitInBranch } from "../deploy/verify-sha.ts";
import { parseCli, requiredString } from "../performance/common.ts";
import { FRONTEND_BRANCH, FRONTEND_REPOSITORY, runDeployScript } from "./common.ts";
import type { Deps, GitHubApi } from "./common.ts";

export async function verifySha(github: GitHubApi, sha: string): Promise<void> {
  await verifyCommitInBranch(github, FRONTEND_REPOSITORY, FRONTEND_BRANCH, sha);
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
