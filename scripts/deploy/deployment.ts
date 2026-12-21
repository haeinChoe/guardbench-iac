// The deploy history of dev is this repository's GitHub Deployments, one task per component. The
// ref of a deployment is the commit of this repository that ran it; the deployed component commit
// is in the payload.

import { describeError, parseCli, requiredString, UsageError, withUsageErrors } from "../performance/common.ts";
import { assertSha, githubApi, setOutput } from "./common.ts";
import type { GitHubApi } from "./common.ts";

export const DEPLOY_ENVIRONMENT = "dev";

export const COMPONENTS = {
  frontend: { task: "deploy:frontend", label: "Frontend" },
  backend: { task: "deploy:backend", label: "Backend" },
} as const;
export type Component = keyof typeof COMPONENTS;

export interface NewDeployment {
  component: Component;
  ref: string;
  sha: string;
  logUrl?: string;
}

export interface Deps {
  github: GitHubApi;
  env: Record<string, string | undefined>;
}

export async function createDeployment(github: GitHubApi, repository: string, input: NewDeployment): Promise<number> {
  const { task, label } = COMPONENTS[input.component];
  const created = await github.request("POST", `/repos/${repository}/deployments`, {
    ref: input.ref,
    task,
    environment: DEPLOY_ENVIRONMENT,
    auto_merge: false,
    required_contexts: [],
    payload: { sha: assertSha(input.sha) },
    description: `${label} ${input.sha}`,
  });
  if (typeof created.id !== "number") {
    throw new Error(`GitHub did not create a deployment: ${JSON.stringify(created)}`);
  }
  await setDeploymentState(github, repository, created.id, "in_progress", input.logUrl);
  return created.id;
}

export async function setDeploymentState(
  github: GitHubApi,
  repository: string,
  id: number,
  state: "in_progress" | "success" | "failure",
  logUrl?: string,
): Promise<void> {
  await github.request("POST", `/repos/${repository}/deployments/${id}/statuses`, {
    state,
    ...(logUrl ? { log_url: logUrl } : {}),
  });
}

function runUrl(env: Deps["env"]): string | undefined {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
  return GITHUB_SERVER_URL && GITHUB_RUN_ID ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` : undefined;
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const [command, ...rest] = argv;
  const repository = deps.env.GITHUB_REPOSITORY;
  if (!repository) {
    throw new UsageError("GITHUB_REPOSITORY is not set");
  }
  if (command === "create") {
    const args = parseCli(rest, { component: requiredString, sha: requiredString, ref: requiredString });
    if (!(args.component in COMPONENTS)) {
      throw new UsageError("--component must be frontend or backend");
    }
    const component = args.component as Component;
    const id = await createDeployment(deps.github, repository, { ...args, component, logUrl: runUrl(deps.env) });
    setOutput(deps.env, "id", String(id));
    console.log(`deployment ${id}`);
  } else if (command === "finish") {
    const args = parseCli(rest, { id: requiredString, state: requiredString });
    if (args.state !== "success" && args.state !== "failure") {
      throw new UsageError("--state must be success or failure");
    }
    await setDeploymentState(deps.github, repository, Number(args.id), args.state, runUrl(deps.env));
    console.log(`deployment ${args.id}: ${args.state}`);
  } else {
    throw new UsageError("expected a command: create or finish");
  }
  return 0;
}

if (import.meta.main) {
  const deps: Deps = { github: githubApi(process.env.GITHUB_TOKEN, process.env.GITHUB_API_URL), env: process.env };
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), deps));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  }
}
