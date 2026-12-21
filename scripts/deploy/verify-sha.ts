// Only a commit in the history of the target branch may be built or deployed.

import { describeError, parseCli, requiredString, withUsageErrors } from "../performance/common.ts";
import { assertSha, githubApi } from "./common.ts";
import type { GitHubApi } from "./common.ts";

export async function verifySha(
  github: GitHubApi,
  repository: string,
  branch: string,
  sha: string,
): Promise<void> {
  assertSha(sha);
  // Comparing <branch>...<sha>: "identical" is the tip of the branch, "behind" is an earlier commit.
  const comparison = await github.request(
    "GET",
    `/repos/${repository}/compare/${branch}...${sha}?per_page=1`,
  );
  if (comparison.status !== "identical" && comparison.status !== "behind") {
    throw new Error(
      `${sha} is not in the history of ${repository} ${branch} (compare status: ${comparison.status})`,
    );
  }
}

export async function main(argv: string[], github: GitHubApi): Promise<number> {
  const args = parseCli(argv, {
    repository: requiredString,
    branch: requiredString,
    sha: requiredString,
  });
  await verifySha(github, args.repository, args.branch, args.sha);
  console.log(`verified: ${args.sha} is in ${args.repository} ${args.branch}`);
  return 0;
}

if (import.meta.main) {
  const github = githubApi(process.env.GITHUB_TOKEN, process.env.GITHUB_API_URL);
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), github));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  }
}
