// Backend deploy and restore against Floci's ECS, with real containers (alpine, `sleep`).
//
// What Floci 2.4.0 does and does not do (observed with the probe behind this test):
//   - It runs a service's tasks once the subnet exists in its EC2, and reports rolloutState
//     COMPLETED with running == desired. Rolling updates, UpdateService, ListTasks and
//     DescribeTasks for stopped tasks (stoppedReason, exitCode) work.
//   - A revision whose container exits at once never gets rolloutState FAILED. No circuit
//     breaker runs: no rollback deployment appears, failedTasks stays 0, and rolloutState
//     flips between COMPLETED and IN_PROGRESS while the service restarts the container.
//   - Container health checks are not run: healthStatus stays UNKNOWN even for `exit 1`.
// So a Worker or API failure cannot be produced here. The fake ECS test covers it. Here the
// tests cover the normal deploy, restore, restore to zero, and reading stopped tasks.
//
// Needs Docker. Run explicitly: npm run test:floci:backend

import {
  ApplicationAutoScalingClient,
  DescribeScalableTargetsCommand,
  RegisterScalableTargetCommand,
} from "@aws-sdk/client-application-auto-scaling";
import {
  CreateClusterCommand,
  CreateServiceCommand,
  DescribeServicesCommand,
  ECSClient,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import type { RegisterTaskDefinitionCommandInput } from "@aws-sdk/client-ecs";
import { CreateSubnetCommand, CreateVpcCommand, EC2Client } from "@aws-sdk/client-ec2";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { TestContext } from "node:test";

import { main, stoppedTasksOf } from "../../scripts/backend-deploy/deploy.ts";
import type { Clock } from "../../scripts/backend-deploy/deploy.ts";
import { monotonic, readJson, sleep, writeJson } from "../../scripts/performance/common.ts";
import { temporaryDirectory } from "../frontend-deploy/fakes.ts";
import { Floci } from "./harness.ts";

const skip = process.env.FLOCI_PIPELINE === "1" ? false : "set FLOCI_PIPELINE=1 to run the Floci test (needs Docker)";
const TIMEOUT = 3 * 60 * 1000;
// The scripts poll every 10 seconds; Floci reconciles every 5, so poll faster.
const clock: Clock = { now: monotonic, sleep: (seconds) => sleep(Math.min(seconds, 2)) };

function definition(family: string, command: string[]): RegisterTaskDefinitionCommandInput {
  return {
    family,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    containerDefinitions: [{ name: "app", image: "alpine:3.17", essential: true, command }],
  };
}

describe("Floci backend deploy", { skip }, () => {
  const floci = new Floci();
  let ecs: ECSClient;
  let scaling: ApplicationAutoScalingClient;
  let subnet: string;

  before(
    async () => {
      try {
        await floci.start();
      } catch (error) {
        floci.stop();
        throw error;
      }
      ecs = floci.client(ECSClient);
      scaling = floci.client(ApplicationAutoScalingClient);
      const ec2 = floci.client(EC2Client);
      const vpc = (await ec2.send(new CreateVpcCommand({ CidrBlock: "10.0.0.0/16" }))).Vpc?.VpcId;
      subnet = (await ec2.send(new CreateSubnetCommand({ VpcId: vpc, CidrBlock: "10.0.1.0/24" }))).Subnet?.SubnetId as string;
      ec2.destroy();
    },
    { timeout: TIMEOUT },
  );

  after(() => {
    ecs?.destroy();
    scaling?.destroy();
    floci.stop();
  });

  /** A cluster with an API and a Worker service on their first revision, each at the given count. */
  async function scenario(t: TestContext, name: string, counts: { api: number; worker: number }) {
    const directory = temporaryDirectory(t);
    await ecs.send(new CreateClusterCommand({ clusterName: name }));
    const names = { api: `${name}-app`, worker: `${name}-worker` };
    const first = {} as Record<"api" | "worker", string>;
    for (const role of ["api", "worker"] as const) {
      const registered = await ecs.send(new RegisterTaskDefinitionCommand(definition(`${name}-${role}`, ["sleep", "3600"])));
      first[role] = registered.taskDefinition?.taskDefinitionArn as string;
      await ecs.send(
        new CreateServiceCommand({
          cluster: name,
          serviceName: names[role],
          taskDefinition: first[role],
          desiredCount: counts[role],
          launchType: "FARGATE",
          deploymentConfiguration: { minimumHealthyPercent: 100, maximumPercent: 200 },
          networkConfiguration: { awsvpcConfiguration: { subnets: [subnet] } },
        }),
      );
    }
    // Terraform registers the Worker's target with minimum 0; the deploy sets the real minimum.
    await scaling.send(
      new RegisterScalableTargetCommand({
        ServiceNamespace: "ecs",
        ScalableDimension: "ecs:service:DesiredCount",
        ResourceId: `service/${name}/${names.worker}`,
        MinCapacity: 0,
        MaxCapacity: 4,
      }),
    );
    const paths = { input: join(directory, "input.json"), state: join(directory, "state.json"), output: join(directory, "result.json") };
    writeJson(paths.input, {
      targets: { clusterName: name, apiServiceName: names.api, workerServiceName: names.worker },
      desiredCounts: { api: 1, worker: 2 },
      taskDefinitions: {
        api: definition(`${name}-api`, ["sleep", "3601"]),
        worker: definition(`${name}-worker`, ["sleep", "3601"]),
      },
    });
    const run = (command: "deploy" | "restore") =>
      main(
        [command, ...(command === "deploy" ? ["--input", paths.input] : []), "--state", paths.state, "--output", paths.output],
        { ecs, scaling, clock, log: () => {} },
      );
    const workerCapacity = async () => {
      const response = await scaling.send(
        new DescribeScalableTargetsCommand({ ServiceNamespace: "ecs", ResourceIds: [`service/${name}/${names.worker}`] }),
      );
      const target = response.ScalableTargets?.[0];
      return { min: target?.MinCapacity, max: target?.MaxCapacity };
    };
    const service = async (role: "api" | "worker") => {
      const response = await ecs.send(new DescribeServicesCommand({ cluster: name, services: [names[role]] }));
      const found = response.services?.[0];
      const primary = found?.deployments?.find((deployment) => deployment.status === "PRIMARY");
      return { taskDefinition: primary?.taskDefinition, rolloutState: primary?.rolloutState, desired: found?.desiredCount, running: found?.runningCount, pending: found?.pendingCount };
    };
    return { names, first, paths, run, service, workerCapacity, result: () => readJson(paths.output) as any };
  }

  it("deploys the Worker and the API, then restores both to the first revision", { timeout: TIMEOUT }, async (t) => {
    const s = await scenario(t, "normal", { api: 1, worker: 1 });
    assert.equal(await s.run("deploy"), 0);
    const { result } = s;
    assert.equal(result().result, "success");
    for (const role of ["api", "worker"] as const) {
      const now = await s.service(role);
      assert.equal(now.taskDefinition, result().services[role].revision);
      assert.notEqual(now.taskDefinition, s.first[role]);
      assert.deepEqual([now.rolloutState, now.running], ["COMPLETED", now.desired]);
    }
    // The Worker was running, so its count was not sent.
    assert.equal((await s.service("worker")).desired, 1);

    assert.equal(await s.run("restore"), 0);
    for (const role of ["api", "worker"] as const) {
      assert.deepEqual(await s.service(role), { taskDefinition: s.first[role], rolloutState: "COMPLETED", desired: 1, running: 1, pending: 0 });
    }
  });

  it("takes a first deploy back to zero services", { timeout: TIMEOUT }, async (t) => {
    const s = await scenario(t, "first", { api: 0, worker: 0 });
    assert.equal(await s.run("deploy"), 0);
    assert.deepEqual([(await s.service("worker")).running, (await s.service("api")).running], [2, 1]);
    // The deploy sets only the minimum; the maximum Terraform registered stays.
    assert.deepEqual(await s.workerCapacity(), { min: 2, max: 4 });

    assert.equal(await s.run("restore"), 0);
    assert.deepEqual(await s.workerCapacity(), { min: 0, max: 4 });
    for (const role of ["api", "worker"] as const) {
      const now = await s.service(role);
      assert.deepEqual([now.desired, now.running, now.pending], [0, 0, 0]);
    }
  });

  it("reads why the tasks of a crashing revision stopped", { timeout: TIMEOUT }, async (t) => {
    const s = await scenario(t, "crash", { api: 1, worker: 1 });
    const crashing = await ecs.send(new RegisterTaskDefinitionCommand(definition("crash-worker", ["sh", "-c", "exit 3"])));
    const revision = crashing.taskDefinition?.taskDefinitionArn as string;
    await ecs.send(new UpdateServiceCommand({ cluster: "crash", service: s.names.worker, taskDefinition: revision }));

    let stopped: Awaited<ReturnType<typeof stoppedTasksOf>> = [];
    for (let attempt = 0; attempt < 30 && stopped.length === 0; attempt += 1) {
      await sleep(2);
      stopped = await stoppedTasksOf({ ecs, scaling, clock, log: () => {} }, "crash", s.names.worker, revision);
    }
    assert.ok(stopped.length >= 1 && stopped.length <= 5, `got ${stopped.length} stopped tasks`);
    assert.equal(stopped[0].stoppedReason, "Essential container in task exited");
    assert.equal(stopped[0].containers[0].exitCode, 3);
  });
});
