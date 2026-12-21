// Deploy the assembled Backend task definitions to ECS: Worker first, then API (ADR 0004).
//
//   deploy  --input <assembled file> --state <file> --output <file>
//   restore --state <file> --output <file>
//
// Before the first change, the state file records what each service ran before and which
// services this run has started to change. A later `restore` (same file) puts them back.

import { ApplicationAutoScalingClient, RegisterScalableTargetCommand } from "@aws-sdk/client-application-auto-scaling";
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import type { Service } from "@aws-sdk/client-ecs";
import { existsSync } from "node:fs";

import {
  describeError,
  monotonic,
  parseCli,
  readJson,
  requiredString,
  sleep,
  UsageError,
  withUsageErrors,
  writeJson,
} from "../performance/common.ts";
import type { BackendDeployInput } from "./task-definitions.ts";

export type Role = "worker" | "api";
/** Worker first, then API. Restore walks the started list backwards. */
export const DEPLOY_ORDER: readonly Role[] = ["worker", "api"];

export interface DeployState {
  cluster: string;
  services: Record<Role, string>;
  /** What each service ran before this deploy. */
  before: Record<Role, { taskDefinition: string; desiredCount: number }>;
  /** The task definitions this deploy registered. */
  revisions: Record<Role, string>;
  /** Services whose UpdateService was (about to be) sent, in order. Written before each update. */
  started: Role[];
}

export interface StoppedTask {
  stoppedReason: string | null;
  containers: { name: string | null; reason: string | null; exitCode: number | null; healthStatus: string | null }[];
}

export interface ServiceResult {
  result: "succeeded" | "failed" | "not-started";
  revision: string | null;
  message?: string;
  stoppedTasks?: StoppedTask[];
}

export interface Clock {
  now(): number;
  sleep(seconds: number): Promise<void>;
}

export interface Deps {
  ecs: ECSClient;
  scaling: ApplicationAutoScalingClient;
  clock?: Clock;
  log?: (line: string) => void;
}

export const POLL_SECONDS = 10;
export const DEPLOY_TIMEOUT_SECONDS = 15 * 60;
export const RESTORE_TIMEOUT_SECONDS = 10 * 60;
const MAX_STOPPED_TASKS = 5;

export const realClock: Clock = { now: monotonic, sleep };

export type Verdict = { state: "done" } | { state: "failed" | "waiting"; message: string };

export function primaryDeployment(service: Service) {
  return service.deployments?.find((deployment) => deployment.status === "PRIMARY");
}

function hasDeployment(service: Service, revision: string): boolean {
  return service.deployments?.some((deployment) => deployment.taskDefinition === revision) ?? false;
}

/**
 * Success only when the PRIMARY deployment is this revision and finished. ECS shows a service
 * it rolled back as stable too, so comparing the revision is what tells the two apart.
 *
 * ECS reads are eventually consistent: right after the update they may still show only the old
 * deployment. `seen` says whether an earlier read showed the new one, so that is not a rollback.
 */
export function judgeDeploy(revision: string, service: Service, seen: boolean): Verdict {
  const failed = service.deployments?.find(
    (deployment) => deployment.taskDefinition === revision && deployment.rolloutState === "FAILED",
  );
  if (failed) {
    return { state: "failed", message: `the new deployment failed: ${failed.rolloutStateReason ?? "no reason given"}` };
  }
  const primary = primaryDeployment(service);
  if (primary?.taskDefinition !== revision) {
    if (!seen && !hasDeployment(service, revision)) {
      return { state: "waiting", message: "ECS does not show the new deployment yet" };
    }
    return { state: "failed", message: `the primary deployment is ${primary?.taskDefinition ?? "missing"}, not the new revision` };
  }
  const running = service.runningCount ?? 0;
  const desired = service.desiredCount ?? 0;
  if (primary.rolloutState === "COMPLETED" && running === desired && desired > 0) {
    return { state: "done" };
  }
  return { state: "waiting", message: `rolloutState ${primary.rolloutState}, running ${running} of ${desired}` };
}

export async function describeServices(ecs: ECSClient, cluster: string, names: string[]): Promise<Map<string, Service>> {
  const response = await ecs.send(new DescribeServicesCommand({ cluster, services: names }));
  return new Map((response.services ?? []).map((service) => [service.serviceName as string, service]));
}

/** Poll until `judge` is done or failed, or the time is up. */
export async function waitFor(
  deps: Required<Deps>,
  cluster: string,
  name: string,
  timeoutSeconds: number,
  judge: (service: Service) => Verdict,
): Promise<Verdict> {
  const deadline = deps.clock.now() + timeoutSeconds;
  for (;;) {
    const service = (await describeServices(deps.ecs, cluster, [name])).get(name);
    const verdict: Verdict = service ? judge(service) : { state: "failed", message: `service ${name} was not found` };
    if (verdict.state !== "waiting") {
      return verdict;
    }
    if (deps.clock.now() >= deadline) {
      return { state: "failed", message: `not finished after ${timeoutSeconds} seconds (${verdict.message})` };
    }
    await deps.clock.sleep(POLL_SECONDS);
  }
}

/** Why recent tasks of this revision stopped. A failed lookup is logged and never hides the real failure. */
export async function stoppedTasksOf(
  deps: Required<Deps>,
  cluster: string,
  service: string,
  revision: string,
): Promise<StoppedTask[]> {
  try {
    const listed = await deps.ecs.send(
      new ListTasksCommand({ cluster, serviceName: service, desiredStatus: "STOPPED", maxResults: MAX_STOPPED_TASKS }),
    );
    if (!listed.taskArns?.length) {
      return [];
    }
    const described = await deps.ecs.send(new DescribeTasksCommand({ cluster, tasks: listed.taskArns }));
    // Only the fields below are kept; container environment and secrets are never read.
    return (described.tasks ?? [])
      .filter((task) => task.taskDefinitionArn === revision)
      .map((task) => ({
        stoppedReason: task.stoppedReason ?? null,
        containers: (task.containers ?? []).map((container) => ({
          name: container.name ?? null,
          reason: container.reason ?? null,
          exitCode: container.exitCode ?? null,
          healthStatus: container.healthStatus ?? null,
        })),
      }));
  } catch (exc) {
    deps.log(`could not read the stopped tasks of ${service}: ${describeError(exc)}`);
    return [];
  }
}

/**
 * Set only the minimum of the Worker's auto scaling target. MaxCapacity is never sent, so the
 * maximum Terraform registered stays. A minimum above the desired count raises the desired count.
 */
async function setWorkerMinimum(deps: Required<Deps>, cluster: string, service: string, minCapacity: number): Promise<void> {
  await deps.scaling.send(
    new RegisterScalableTargetCommand({
      ServiceNamespace: "ecs",
      ScalableDimension: "ecs:service:DesiredCount",
      ResourceId: `service/${cluster}/${service}`,
      MinCapacity: minCapacity,
    }),
  );
}

function withDefaults(deps: Deps): Required<Deps> {
  return { clock: realClock, log: console.log, ...deps };
}

/** The current taskDefinition and desiredCount of both services; stops when one is missing or not ACTIVE. */
async function readCurrent(deps: Required<Deps>, cluster: string, names: Record<Role, string>) {
  const found = await describeServices(deps.ecs, cluster, Object.values(names));
  const before = {} as DeployState["before"];
  for (const role of DEPLOY_ORDER) {
    const service = found.get(names[role]);
    if (service?.status !== "ACTIVE" || !service.taskDefinition) {
      throw new Error(`the ${role} service ${names[role]} is ${service ? `${service.status}` : "missing"}; nothing was changed`);
    }
    before[role] = { taskDefinition: service.taskDefinition, desiredCount: service.desiredCount ?? 0 };
  }
  return before;
}

export async function deploy(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { input: requiredString, state: requiredString, output: requiredString });
  const d = withDefaults(deps);
  const input = readJson(args.input) as unknown as BackendDeployInput;
  const cluster = input.targets.clusterName;
  const names = { api: input.targets.apiServiceName, worker: input.targets.workerServiceName };
  const services: Record<Role, ServiceResult> = {
    worker: { result: "not-started", revision: null },
    api: { result: "not-started", revision: null },
  };
  let message: string | undefined;

  try {
    const before = await readCurrent(d, cluster, names);
    // Both task definitions are registered before any service is touched.
    const revisions = {} as DeployState["revisions"];
    for (const role of DEPLOY_ORDER) {
      const registered = await d.ecs.send(new RegisterTaskDefinitionCommand(input.taskDefinitions[role]));
      revisions[role] = registered.taskDefinition?.taskDefinitionArn as string;
      services[role].revision = revisions[role];
    }
    const state: DeployState = { cluster, services: names, before, revisions, started: [] };
    writeJson(args.state, state);

    for (const role of DEPLOY_ORDER) {
      state.started.push(role);
      writeJson(args.state, state);
      // Failed until proven otherwise, so an error while waiting is not reported as "not-started".
      services[role].result = "failed";
      // A running Worker keeps the count that auto scaling chose; only a stopped one gets the start count.
      const count =
        role === "api" ? input.desiredCounts.api : before.worker.desiredCount === 0 ? input.desiredCounts.worker : undefined;
      d.log(`updating ${names[role]} to ${revisions[role]}`);
      await d.ecs.send(
        new UpdateServiceCommand({
          cluster,
          service: names[role],
          taskDefinition: revisions[role],
          ...(count === undefined ? {} : { desiredCount: count }),
        }),
      );
      if (role === "worker") {
        // Terraform registers the target with minimum 0. Setting it before the update would start
        // the old revision; after the API, auto scaling could shrink the Worker meanwhile.
        await setWorkerMinimum(d, cluster, names.worker, input.desiredCounts.worker);
      }
      let seen = false;
      const verdict = await waitFor(d, cluster, names[role], DEPLOY_TIMEOUT_SECONDS, (service) => {
        const current = judgeDeploy(revisions[role], service, seen);
        seen ||= hasDeployment(service, revisions[role]);
        return current;
      });
      if (verdict.state === "done") {
        services[role].result = "succeeded";
        continue;
      }
      const stopped = await stoppedTasksOf(d, cluster, names[role], revisions[role]);
      services[role] = { ...services[role], result: "failed", message: verdict.message, stoppedTasks: stopped };
      message = `the ${role} deployment failed: ${services[role].message}`;
      for (const task of stopped) {
        d.log(`stopped task of ${names[role]}: ${JSON.stringify(task)}`);
      }
      break;
    }
  } catch (exc) {
    message = describeError(exc);
  }

  const succeeded = message === undefined;
  writeJson(args.output, { result: succeeded ? "success" : "failed", message: message ?? null, services });
  d.log(succeeded ? "deployed" : `deploy failed: ${message}`);
  return succeeded ? 0 : 1;
}

/** Settled again at the revision it ran before, or empty when it was brought down to zero. */
export function judgeRestore(before: DeployState["before"][Role], service: Service): Verdict {
  const running = service.runningCount ?? 0;
  const desired = service.desiredCount ?? 0;
  if (before.desiredCount === 0) {
    const pending = service.pendingCount ?? 0;
    return desired === 0 && running === 0 && pending === 0
      ? { state: "done" }
      : { state: "waiting", message: `desired ${desired}, running ${running}, pending ${pending}` };
  }
  const failed = service.deployments?.find(
    (deployment) => deployment.taskDefinition === before.taskDefinition && deployment.rolloutState === "FAILED",
  );
  if (failed) {
    return { state: "failed", message: `the restoring deployment failed: ${failed.rolloutStateReason ?? "no reason given"}` };
  }
  const primary = primaryDeployment(service);
  if (primary?.taskDefinition === before.taskDefinition && primary.rolloutState === "COMPLETED" && running === desired) {
    return { state: "done" };
  }
  return { state: "waiting", message: `primary ${primary?.taskDefinition ?? "missing"}, running ${running} of ${desired}` };
}

/**
 * Put the services this deploy started back, last started first. A service ECS already recovered
 * gets the same request, which starts no new deployment. One failure does not stop the others.
 */
export async function restore(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { state: requiredString, output: requiredString });
  const d = withDefaults(deps);
  // deploy writes the state before its first change; without it nothing was touched.
  const state = existsSync(args.state) ? (readJson(args.state) as unknown as DeployState) : null;
  if (state === null || state.started.length === 0) {
    writeJson(args.output, { result: "unchanged", services: {} });
    d.log("nothing was changed; there is nothing to restore");
    return 0;
  }

  const services: Partial<Record<Role, ServiceResult>> = {};
  for (const role of [...state.started].reverse()) {
    const before = state.before[role];
    // Zero stays zero, the API gets its old count back, and a Worker that was running keeps the
    // count auto scaling chose.
    const count = before.desiredCount === 0 || role === "api" ? before.desiredCount : undefined;
    try {
      d.log(`restoring ${state.services[role]} to ${before.taskDefinition}`);
      await d.ecs.send(
        new UpdateServiceCommand({
          cluster: state.cluster,
          service: state.services[role],
          taskDefinition: before.taskDefinition,
          ...(count === undefined ? {} : { desiredCount: count }),
        }),
      );
      if (role === "worker" && before.desiredCount === 0) {
        // This deploy raised the minimum. Left there, any later change to the target would start the Worker again.
        await setWorkerMinimum(d, state.cluster, state.services.worker, 0);
      }
      const verdict = await waitFor(d, state.cluster, state.services[role], RESTORE_TIMEOUT_SECONDS, (service) =>
        judgeRestore(before, service),
      );
      services[role] =
        verdict.state === "done"
          ? { result: "succeeded", revision: before.taskDefinition }
          : { result: "failed", revision: before.taskDefinition, message: verdict.message };
    } catch (exc) {
      services[role] = { result: "failed", revision: before.taskDefinition, message: describeError(exc) };
    }
    d.log(`${state.services[role]}: ${services[role]?.result}${services[role]?.message ? ` (${services[role]?.message})` : ""}`);
  }
  const ok = Object.values(services).every((service) => service.result === "succeeded");
  writeJson(args.output, { result: ok ? "restored" : "failed", services });
  return ok ? 0 : 1;
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "deploy") {
    return deploy(rest, deps);
  }
  if (command === "restore") {
    return restore(rest, deps);
  }
  throw new UsageError(`unknown command '${command ?? ""}'; use deploy or restore`);
}

if (import.meta.main) {
  const ecs = new ECSClient({});
  const scaling = new ApplicationAutoScalingClient({});
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), { ecs, scaling }));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  } finally {
    ecs.destroy();
    scaling.destroy();
  }
}
