// Decide whether a Backend commit may be deployed. Read only: nothing is registered or changed.
//
//   --sha <commit> --input <assembled file> --image <image the image workflow returned>
//
// Fails when the assembled images are not that image, when the commit has no Worker health check,
// or when its database migrations are older than those of the running services (ADR 0004).

import { DescribeServicesCommand, DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";

import { assertSha, githubApi } from "../deploy/common.ts";
import type { GitHubApi } from "../deploy/common.ts";
import { describeError, parseCli, readJson, requiredString, withUsageErrors } from "../performance/common.ts";
import type { BackendDeployInput } from "./task-definitions.ts";

export const BACKEND_REPOSITORY = "haeinChoe/guardbench-backend";
export const MIGRATION_DIRECTORY = "src/main/resources/db/migration";

// The first Backend commit with the Worker health check (guardbench-backend#62). An older commit
// cannot prove that a new Worker reads its queues, so it must not replace a working Worker, and a
// rollback must not go back to it either (ADR 0004).
export const WORKER_HEALTH_CHECK_COMMIT = "8b6b53c38d4dd650629f0c04b48167cb0cceef1a";

export interface Deps {
  ecs: ECSClient;
  github: GitHubApi;
  log?: (line: string) => void;
}

/** The image of every task definition must be the one the image workflow returned. */
export function checkImages(input: BackendDeployInput, image: string): void {
  for (const role of ["worker", "api"] as const) {
    const actual = input.taskDefinitions[role].containerDefinitions?.map((container) => container.image);
    if (!actual?.length || actual.some((value) => value !== image)) {
      throw new Error(`the ${role} task definition uses ${actual?.join(", ") ?? "no image"}, not ${image}`);
    }
  }
}

/** The commit must be the health check commit itself or come after it. */
export async function checkHealthCheck(github: GitHubApi, sha: string): Promise<void> {
  const comparison = await github.request(
    "GET",
    `/repos/${BACKEND_REPOSITORY}/compare/${WORKER_HEALTH_CHECK_COMMIT}...${sha}?per_page=1`,
  );
  if (comparison.status !== "ahead" && comparison.status !== "identical") {
    throw new Error(
      `${sha} has no Worker health check: it is not ${WORKER_HEALTH_CHECK_COMMIT} or a later commit (compare status: ${comparison.status})`,
    );
  }
}

/** The highest migration version (V<number>__*.sql) of a commit. */
export async function migrationVersion(github: GitHubApi, sha: string): Promise<number> {
  const entries = await github.request("GET", `/repos/${BACKEND_REPOSITORY}/contents/${MIGRATION_DIRECTORY}?ref=${sha}`);
  const versions = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry.type === "file")
    .map((entry) => /^V(\d+)__.+\.sql$/.exec(String(entry.name)))
    .filter((match) => match !== null)
    .map((match) => Number(match[1]));
  if (versions.length === 0) {
    throw new Error(`${sha} has no migration file named V<number>__*.sql in ${MIGRATION_DIRECTORY}`);
  }
  return Math.max(...versions);
}

/** The commit each service that is up runs, from the image tag of its current task definition. */
export async function runningCommits(ecs: ECSClient, input: BackendDeployInput): Promise<Map<string, string>> {
  const { clusterName, apiServiceName, workerServiceName } = input.targets;
  const described = await ecs.send(new DescribeServicesCommand({ cluster: clusterName, services: [apiServiceName, workerServiceName] }));
  const commits = new Map<string, string>();
  for (const name of [apiServiceName, workerServiceName]) {
    const service = described.services?.find((candidate) => candidate.serviceName === name);
    if (service?.status !== "ACTIVE" || !service.taskDefinition) {
      throw new Error(`the service ${name} is ${service ? service.status : "missing"}`);
    }
    if (!service.desiredCount && !service.runningCount) {
      continue;
    }
    // Only the current task definition is read: a deploy still in progress is stopped by the
    // workflow's concurrency limit.
    const definition = await ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: service.taskDefinition }));
    const image = definition.taskDefinition?.containerDefinitions?.[0]?.image ?? "";
    const tag = /:([^:/@]+)$/.exec(image)?.[1] ?? "";
    commits.set(name, assertSha(tag));
  }
  return commits;
}

export async function checkTarget(args: { sha: string; input: BackendDeployInput; image: string }, deps: Deps): Promise<void> {
  const log = deps.log ?? console.log;
  assertSha(args.sha);
  checkImages(args.input, args.image);
  await checkHealthCheck(deps.github, args.sha);

  const running = await runningCommits(deps.ecs, args.input);
  if (running.size === 0) {
    log("Neither service is up, so the migration versions are not compared.");
    return;
  }
  const target = await migrationVersion(deps.github, args.sha);
  const versions = new Map<string, number>();
  for (const sha of new Set(running.values())) {
    versions.set(sha, await migrationVersion(deps.github, sha));
  }
  const current = Math.max(...versions.values());
  if (target < current) {
    throw new Error(
      `the migration version of ${args.sha} is ${target}, lower than ${current} of the running services. ` +
        "The database has to be reset first: see the DB reset steps in docs/backend-deploy.md",
    );
  }
  log(`migration version ${target} is not lower than ${current} of the running services`);
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { sha: requiredString, input: requiredString, image: requiredString });
  const input = readJson(args.input) as unknown as BackendDeployInput;
  await checkTarget({ sha: args.sha, input, image: args.image }, deps);
  console.log(`${args.sha} may be deployed`);
  return 0;
}

if (import.meta.main) {
  const ecs = new ECSClient({});
  const github = githubApi(process.env.GITHUB_TOKEN, process.env.GITHUB_API_URL);
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), { ecs, github }));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  } finally {
    ecs.destroy();
  }
}
