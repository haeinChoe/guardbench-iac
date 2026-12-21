// Backend deploy and restore against a fake ECS that keeps state. The fake rejects any
// UpdateService without a task definition (the deploy role's condition), so every test checks that.
// It also keeps the Worker's auto scaling minimum, like AWS: a minimum above the desired count
// raises the count, and a request with MaxCapacity is refused (the deploy must never send it).

import { RegisterScalableTargetCommand } from "@aws-sdk/client-application-auto-scaling";
import type { ApplicationAutoScalingClient } from "@aws-sdk/client-application-auto-scaling";
import {
  DescribeServicesCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  RegisterTaskDefinitionCommand,
  UpdateServiceCommand,
} from "@aws-sdk/client-ecs";
import type { ECSClient, Service } from "@aws-sdk/client-ecs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";

import { judgeDeploy, judgeRestore, main } from "../../scripts/backend-deploy/deploy.ts";
import type { Clock, DeployState } from "../../scripts/backend-deploy/deploy.ts";
import { readJson, writeJson } from "../../scripts/performance/common.ts";
import { temporaryDirectory } from "../frontend-deploy/fakes.ts";

const CLUSTER = "guardbench-dev";
const API = "guardbench-dev-app";
const WORKER = "guardbench-dev-worker";
const OLD = { api: "arn:td/app:1", worker: "arn:td/worker:1" };

/** The only RegisterScalableTarget request the deploy sends: the minimum, never MaxCapacity. */
function scalingRequest(minCapacity: number) {
  return {
    ServiceNamespace: "ecs",
    ScalableDimension: "ecs:service:DesiredCount",
    ResourceId: `service/${CLUSTER}/${WORKER}`,
    MinCapacity: minCapacity,
  };
}

/** What a new revision does in ECS: finishes, is rolled back by the circuit breaker, or never finishes. */
type Outcome = "ok" | "fail" | "stuck";

interface FakeService {
  status: string;
  taskDefinition: string;
  desiredCount: number;
  running: number;
  pending: number;
  deployments: { status: string; taskDefinition: string; rolloutState: string }[];
  started: number;
}

class FakeEcs {
  readonly calls: { name: string; input: any }[] = [];
  readonly services = new Map<string, FakeService>();
  readonly registered = new Set<string>();
  outcomes: Record<string, Outcome> = {};
  failRegister: string | null = null;
  failRestore = new Set<string>();
  failScaling = false;
  /** The minimum of the Worker's auto scaling target. */
  workerMinimum = 0;
  failListTasks = false;
  /** After an update, this many reads still show the service as it was before. */
  staleReads = 0;
  /** Reads fail once this many updates were sent. */
  failReadsAfterUpdates = Infinity;
  private stale = new Map<string, { left: number; service: Service }>();
  stopped: any[] = [];
  private revision = 10;

  constructor(counts: { api: number; worker: number }) {
    this.services.set(API, this.fresh(OLD.api, counts.api));
    this.services.set(WORKER, this.fresh(OLD.worker, counts.worker));
  }

  private fresh(taskDefinition: string, desiredCount: number): FakeService {
    return {
      status: "ACTIVE",
      taskDefinition,
      desiredCount,
      running: desiredCount,
      pending: 0,
      deployments: [{ status: "PRIMARY", taskDefinition, rolloutState: "COMPLETED" }],
      started: 0,
    };
  }

  get client(): ECSClient {
    return { send: (command: unknown) => this.send(command) } as unknown as ECSClient;
  }

  get scalingClient(): ApplicationAutoScalingClient {
    return { send: (command: unknown) => this.sendScaling(command) } as unknown as ApplicationAutoScalingClient;
  }

  names(...kinds: string[]): string[] {
    return this.calls
      .filter((call) => kinds.includes(call.name))
      .map((call) => `${call.name}:${call.input.service ?? call.input.family ?? call.input.ResourceId ?? ""}`);
  }

  private async sendScaling(command: any): Promise<any> {
    const input = command.input;
    this.calls.push({ name: command.constructor.name.replace("Command", ""), input });
    if (!(command instanceof RegisterScalableTargetCommand)) {
      throw new Error(`unexpected command ${command.constructor.name}`);
    }
    if ("MaxCapacity" in input) {
      throw new Error("RegisterScalableTarget with MaxCapacity is not allowed");
    }
    if (input.ServiceNamespace !== "ecs" || input.ScalableDimension !== "ecs:service:DesiredCount" || input.ResourceId !== `service/${CLUSTER}/${WORKER}`) {
      throw new Error(`unexpected scalable target ${JSON.stringify(input)}`);
    }
    if (this.failScaling) {
      throw new Error("RegisterScalableTarget failed");
    }
    this.workerMinimum = input.MinCapacity;
    // AWS raises the desired count to a higher minimum at once.
    const service = this.services.get(WORKER) as FakeService;
    if (service.desiredCount < this.workerMinimum) {
      service.desiredCount = this.workerMinimum;
      service.running = this.workerMinimum;
    }
    return {};
  }

  private async send(command: any): Promise<any> {
    const input = command.input;
    this.calls.push({ name: command.constructor.name.replace("Command", ""), input });
    if (command instanceof DescribeServicesCommand) {
      const found = input.services.filter((name: string) => this.services.has(name));
      if (this.updates().length >= this.failReadsAfterUpdates) {
        throw new Error("DescribeServices failed");
      }
      return { services: found.map((name: string) => this.read(name)) };
    }
    if (command instanceof RegisterTaskDefinitionCommand) {
      if (input.family === this.failRegister) {
        throw new Error(`cannot register ${input.family}`);
      }
      const arn = `arn:td/${input.family}:${this.revision++}`;
      this.registered.add(arn);
      return { taskDefinition: { taskDefinitionArn: arn } };
    }
    if (command instanceof UpdateServiceCommand) {
      this.stale.set(input.service, { left: this.staleReads, service: this.describe(input.service) });
      return this.update(input);
    }
    if (command instanceof ListTasksCommand) {
      if (this.failListTasks) {
        throw new Error("ListTasks is not allowed");
      }
      return { taskArns: this.stopped.map((task) => task.taskArn) };
    }
    if (command instanceof DescribeTasksCommand) {
      return { tasks: this.stopped.filter((task) => input.tasks.includes(task.taskArn)) };
    }
    throw new Error(`unexpected command ${command.constructor.name}`);
  }

  private read(name: string): Service {
    const old = this.stale.get(name);
    if (old && old.left > 0) {
      old.left -= 1;
      return old.service;
    }
    return this.describe(name);
  }

  private describe(name: string): Service {
    const service = this.services.get(name) as FakeService;
    return {
      serviceName: name,
      status: service.status,
      taskDefinition: service.taskDefinition,
      desiredCount: service.desiredCount,
      runningCount: service.running,
      pendingCount: service.pending,
      deployments: structuredClone(service.deployments) as Service["deployments"],
    };
  }

  private update(input: any): Record<string, never> {
    if (typeof input.taskDefinition !== "string") {
      throw new Error("UpdateService without a task definition is not allowed");
    }
    if (this.failRestore.has(input.service) && !this.registered.has(input.taskDefinition)) {
      throw new Error(`cannot restore ${input.service}`);
    }
    const service = this.services.get(input.service) as FakeService;
    const previousCount = service.desiredCount;
    service.desiredCount = input.desiredCount ?? service.desiredCount;
    if (input.taskDefinition === service.taskDefinition) {
      service.running = service.desiredCount;
      return {};
    }
    // A new deployment starts.
    service.started += 1;
    const previous = service.taskDefinition;
    const outcome = this.registered.has(input.taskDefinition) ? (this.outcomes[input.service] ?? "ok") : "ok";
    if (outcome === "fail") {
      // The circuit breaker brings the previous revision back. A bootstrap revision runs nothing.
      service.running = previousCount === 0 ? 0 : service.desiredCount;
      service.deployments = [
        { status: "PRIMARY", taskDefinition: previous, rolloutState: "COMPLETED" },
        { status: "INACTIVE", taskDefinition: input.taskDefinition, rolloutState: "FAILED" },
      ];
      return {};
    }
    service.taskDefinition = input.taskDefinition;
    service.running = outcome === "ok" ? service.desiredCount : 0;
    service.pending = 0;
    service.deployments = [
      { status: "PRIMARY", taskDefinition: input.taskDefinition, rolloutState: outcome === "ok" ? "COMPLETED" : "IN_PROGRESS" },
    ];
    return {};
  }

  /** The task definition and counts of a service, as a test would read them. */
  state(name: string) {
    const service = this.services.get(name) as FakeService;
    return { taskDefinition: service.taskDefinition, desired: service.desiredCount, running: service.running };
  }

  scalingCalls() {
    return this.calls.filter((call) => call.name === "RegisterScalableTarget").map((call) => call.input);
  }

  updates(): { service: string; taskDefinition: string; desiredCount?: number }[] {
    return this.calls.filter((call) => call.name === "UpdateService").map((call) => call.input);
  }
}

/** Time that only moves when the code sleeps, so waiting costs nothing. */
class VirtualClock implements Clock {
  time = 0;
  now = () => this.time;
  sleep = async (seconds: number) => {
    this.time += seconds;
  };
}

function setup(t: TestContext, counts: { api: number; worker: number }) {
  const directory = temporaryDirectory(t);
  const fake = new FakeEcs(counts);
  const clock = new VirtualClock();
  const paths = { input: join(directory, "input.json"), state: join(directory, "state.json"), output: join(directory, "result.json") };
  writeJson(paths.input, {
    targets: { clusterName: CLUSTER, apiServiceName: API, workerServiceName: WORKER },
    desiredCounts: { api: 1, worker: 2 },
    taskDefinitions: { api: { family: "app" }, worker: { family: "worker" } },
  });
  const run = (command: "deploy" | "restore") => {
    const args = command === "deploy" ? ["--input", paths.input, "--state", paths.state, "--output", paths.output] : ["--state", paths.state, "--output", paths.output];
    return main([command, ...args], { ecs: fake.client, scaling: fake.scalingClient, clock, log: () => {} });
  };
  const result = () => readJson(paths.output) as any;
  const state = () => readJson(paths.state) as unknown as DeployState;
  return { fake, clock, paths, run, result, state };
}

describe("deploy", () => {
  it("registers both task definitions, then updates the Worker and then the API", async (t) => {
    const { fake, run, result, state } = setup(t, { api: 1, worker: 3 });
    assert.equal(await run("deploy"), 0);

    assert.equal(fake.calls[0].name, "DescribeServices");
    assert.deepEqual(fake.names("RegisterTaskDefinition", "UpdateService"), [
      "RegisterTaskDefinition:worker",
      "RegisterTaskDefinition:app",
      `UpdateService:${WORKER}`,
      `UpdateService:${API}`,
    ]);
    // A running Worker keeps the count auto scaling chose; the API always gets its count.
    const [worker, api] = fake.updates();
    assert.equal(worker.desiredCount, undefined);
    assert.equal(api.desiredCount, 1);
    assert.deepEqual(state().before, { worker: { taskDefinition: OLD.worker, desiredCount: 3 }, api: { taskDefinition: OLD.api, desiredCount: 1 } });
    assert.deepEqual(state().started, ["worker", "api"]);
    assert.equal(result().result, "success");
    assert.equal(result().services.worker.revision, worker.taskDefinition);
    assert.equal(fake.state(API).taskDefinition, api.taskDefinition);
    // The minimum is sent on every deploy, and it does not change the count a running Worker has.
    assert.deepEqual(fake.scalingCalls(), [scalingRequest(2)]);
    assert.equal(fake.workerMinimum, 2);
    assert.equal(fake.state(WORKER).desired, 3);
  });

  it("sends the start count to a Worker that was at zero", async (t) => {
    const { fake, run } = setup(t, { api: 0, worker: 0 });
    assert.equal(await run("deploy"), 0);
    assert.deepEqual(fake.updates().map((update) => update.desiredCount), [2, 1]);
  });

  it("sets the Worker minimum right after its update, before waiting and before the API", async (t) => {
    const { fake, run } = setup(t, { api: 0, worker: 0 });
    assert.equal(await run("deploy"), 0);

    assert.deepEqual(fake.names("UpdateService", "RegisterScalableTarget"), [
      `UpdateService:${WORKER}`,
      `RegisterScalableTarget:service/${CLUSTER}/${WORKER}`,
      `UpdateService:${API}`,
    ]);
    const names = fake.calls.map((call) => call.name);
    const update = names.indexOf("UpdateService");
    assert.equal(names[update + 1], "RegisterScalableTarget");
    assert.equal(names[update + 2], "DescribeServices");
    assert.deepEqual(fake.scalingCalls(), [scalingRequest(2)]);
    assert.equal(fake.workerMinimum, 2);
    assert.equal(fake.state(WORKER).desired, 2);
  });

  it("fails the Worker and does not start the API when the minimum cannot be set", async (t) => {
    const { fake, run, result, state } = setup(t, { api: 0, worker: 0 });
    fake.failScaling = true;
    assert.equal(await run("deploy"), 1);

    assert.match(result().message, /RegisterScalableTarget failed/);
    assert.equal(result().services.worker.result, "failed");
    assert.equal(result().services.api.result, "not-started");
    assert.deepEqual(fake.updates().map((update) => update.service), [WORKER]);
    assert.deepEqual(state().started, ["worker"]);

    fake.failScaling = false;
    assert.equal(await run("restore"), 0);
    assert.equal(result().result, "restored");
    assert.deepEqual(fake.state(WORKER), { taskDefinition: OLD.worker, desired: 0, running: 0 });
    assert.equal(fake.workerMinimum, 0);
  });

  it("changes nothing when a service is missing or not ACTIVE", async (t) => {
    const { fake, run, paths, result } = setup(t, { api: 1, worker: 1 });
    (fake.services.get(API) as FakeService).status = "DRAINING";
    assert.equal(await run("deploy"), 1);
    assert.match(result().message, /DRAINING/);
    fake.services.delete(WORKER);
    assert.equal(await run("deploy"), 1);
    assert.match(result().message, /missing/);
    assert.deepEqual(fake.names("RegisterTaskDefinition", "UpdateService"), []);
    assert.equal(existsSync(paths.state), false);
  });

  it("leaves the services alone when a task definition cannot be registered", async (t) => {
    const { fake, run, paths, result } = setup(t, { api: 1, worker: 3 });
    fake.failRegister = "app";
    assert.equal(await run("deploy"), 1);
    assert.match(result().message, /cannot register app/);
    assert.deepEqual(fake.names("UpdateService"), []);
    assert.equal(existsSync(paths.state), false);
    assert.equal(await run("restore"), 0);
    assert.equal(result().result, "unchanged");
    assert.deepEqual(fake.names("UpdateService"), []);
  });

  it("does not deploy the API when the Worker fails, and shows why its tasks stopped", async (t) => {
    const { fake, run, result, state } = setup(t, { api: 1, worker: 3 });
    fake.outcomes[WORKER] = "fail";
    fake.stopped = [
      { taskArn: "t1", taskDefinitionArn: "arn:td/worker:10", stoppedReason: "Task failed container health checks", containers: [{ name: "app", reason: "Essential container exited", exitCode: 1, healthStatus: "UNHEALTHY" }], overrides: { containerOverrides: [{ environment: [{ name: "X", value: "SECRET" }] }] } },
      { taskArn: "t2", taskDefinitionArn: OLD.worker, stoppedReason: "Scaling activity", containers: [] },
    ];
    assert.equal(await run("deploy"), 1);

    assert.deepEqual(fake.updates().map((update) => update.service), [WORKER]);
    assert.deepEqual(state().started, ["worker"]);
    assert.equal(result().result, "failed");
    assert.equal(result().services.api.result, "not-started");
    assert.deepEqual(result().services.worker.stoppedTasks, [
      { stoppedReason: "Task failed container health checks", containers: [{ name: "app", reason: "Essential container exited", exitCode: 1, healthStatus: "UNHEALTHY" }] },
    ]);
    assert.doesNotMatch(JSON.stringify(result()), /SECRET/);
    const listing = fake.calls.find((call) => call.name === "ListTasks")?.input;
    assert.equal(listing.desiredStatus, "STOPPED");
    assert.equal(listing.maxResults, 5);
  });

  it("reports the original failure when the stopped tasks cannot be read", async (t) => {
    const { fake, run, result } = setup(t, { api: 1, worker: 3 });
    fake.outcomes[WORKER] = "fail";
    fake.failListTasks = true;
    assert.equal(await run("deploy"), 1);
    assert.match(result().services.worker.message, /deployment failed/);
    assert.deepEqual(result().services.worker.stoppedTasks, []);
  });

  it("waits while ECS still shows only the old deployment right after the update", async (t) => {
    const { fake, run, result } = setup(t, { api: 1, worker: 3 });
    fake.staleReads = 2;
    assert.equal(await run("deploy"), 0);
    assert.equal(result().result, "success");
  });

  it("reports a service as failed, not as not started, when reading it fails after the update", async (t) => {
    const { fake, run, result, state } = setup(t, { api: 1, worker: 3 });
    fake.failReadsAfterUpdates = 1;
    assert.equal(await run("deploy"), 1);
    assert.match(result().message, /DescribeServices failed/);
    assert.equal(result().services.worker.result, "failed");
    assert.equal(result().services.api.result, "not-started");
    assert.deepEqual(state().started, ["worker"]);
  });

  it("fails a deployment that does not finish in 15 minutes", async (t) => {
    const { fake, clock, run, result } = setup(t, { api: 1, worker: 3 });
    fake.outcomes[WORKER] = "stuck";
    assert.equal(await run("deploy"), 1);
    assert.match(result().services.worker.message, /not finished after 900 seconds/);
    assert.ok(clock.time >= 900);
    assert.deepEqual(fake.updates().map((update) => update.service), [WORKER]);
  });
});

describe("restore", () => {
  it("brings the API and then the Worker back after an API failure, even though the deploy stays failed", async (t) => {
    const { fake, run, result } = setup(t, { api: 1, worker: 3 });
    fake.outcomes[API] = "fail";
    assert.equal(await run("deploy"), 1);
    assert.equal(result().services.worker.result, "succeeded");
    assert.equal(result().services.api.result, "failed");
    // The circuit breaker has already recovered the API: it looks stable at the old revision.
    assert.equal(fake.state(API).taskDefinition, OLD.api);
    const apiDeployments = (fake.services.get(API) as FakeService).started;

    fake.calls.length = 0;
    assert.equal(await run("restore"), 0);
    assert.deepEqual(fake.updates(), [
      { cluster: CLUSTER, service: API, taskDefinition: OLD.api, desiredCount: 1 },
      { cluster: CLUSTER, service: WORKER, taskDefinition: OLD.worker },
    ]);
    assert.equal((fake.services.get(API) as FakeService).started, apiDeployments, "restoring a recovered service starts no deployment");
    assert.deepEqual(fake.state(WORKER), { taskDefinition: OLD.worker, desired: 3, running: 3 });
    assert.equal(result().result, "restored");
    // A Worker that was running keeps the minimum the deploy set.
    assert.deepEqual(fake.scalingCalls(), []);
    assert.equal(fake.workerMinimum, 2);
  });

  it("takes a first deploy back to zero services and a zero minimum", async (t) => {
    const { fake, run } = setup(t, { api: 0, worker: 0 });
    fake.outcomes[API] = "fail";
    assert.equal(await run("deploy"), 1);
    assert.deepEqual(fake.state(WORKER).desired, 2);
    assert.equal(fake.workerMinimum, 2);
    fake.calls.length = 0;
    assert.equal(await run("restore"), 0);
    for (const name of [API, WORKER]) {
      assert.deepEqual(fake.state(name), { taskDefinition: name === API ? OLD.api : OLD.worker, desired: 0, running: 0 });
    }
    assert.equal(fake.workerMinimum, 0);
    // The minimum goes back to 0 only after the Worker was set to zero.
    assert.deepEqual(fake.names("UpdateService", "RegisterScalableTarget"), [
      `UpdateService:${API}`,
      `UpdateService:${WORKER}`,
      `RegisterScalableTarget:service/${CLUSTER}/${WORKER}`,
    ]);
    assert.deepEqual(fake.scalingCalls(), [scalingRequest(0)]);
  });

  it("takes a failed first Worker back to zero services and a zero minimum", async (t) => {
    const { fake, run, result } = setup(t, { api: 0, worker: 0 });
    fake.outcomes[WORKER] = "fail";
    assert.equal(await run("deploy"), 1);
    assert.equal(result().services.api.result, "not-started");
    assert.equal(fake.workerMinimum, 2);
    assert.equal(await run("restore"), 0);
    assert.deepEqual(fake.state(WORKER), { taskDefinition: OLD.worker, desired: 0, running: 0 });
    assert.equal(fake.workerMinimum, 0);
  });

  it("reports a failed minimum reset as the failure of the Worker and still restores the API", async (t) => {
    const { fake, run, result } = setup(t, { api: 0, worker: 0 });
    fake.outcomes[API] = "fail";
    assert.equal(await run("deploy"), 1);
    fake.failScaling = true;
    assert.equal(await run("restore"), 1);
    assert.equal(result().services.api.result, "succeeded");
    assert.equal(result().services.worker.result, "failed");
    assert.match(result().services.worker.message, /RegisterScalableTarget failed/);
  });

  it("brings back the Worker after a cancel right after its start was recorded", async (t) => {
    const { fake, run, paths, result } = setup(t, { api: 1, worker: 3 });
    const state: DeployState = {
      cluster: CLUSTER,
      services: { api: API, worker: WORKER },
      before: { api: { taskDefinition: OLD.api, desiredCount: 1 }, worker: { taskDefinition: OLD.worker, desiredCount: 3 } },
      revisions: { api: "arn:td/app:10", worker: "arn:td/worker:11" },
      started: ["worker"],
    };
    writeJson(paths.state, state);
    // The Worker had begun rolling to the new revision when the run stopped.
    fake.registered.add("arn:td/worker:11");
    fake.outcomes[WORKER] = "stuck";
    await fake.client.send(new UpdateServiceCommand({ cluster: CLUSTER, service: WORKER, taskDefinition: "arn:td/worker:11" }));
    fake.calls.length = 0;

    assert.equal(await run("restore"), 0);
    assert.deepEqual(fake.updates(), [{ cluster: CLUSTER, service: WORKER, taskDefinition: OLD.worker }]);
    assert.deepEqual(fake.state(WORKER), { taskDefinition: OLD.worker, desired: 3, running: 3 });
    assert.deepEqual(Object.keys(result().services), ["worker"]);
  });

  it("tries the other service when one restore fails, and exits 1", async (t) => {
    const { fake, run, result } = setup(t, { api: 1, worker: 3 });
    fake.outcomes[API] = "stuck";
    assert.equal(await run("deploy"), 1);
    fake.failRestore.add(API);
    assert.equal(await run("restore"), 1);
    assert.equal(result().services.api.result, "failed");
    assert.match(result().services.api.message, /cannot restore/);
    assert.equal(result().services.worker.result, "succeeded");
    assert.equal(fake.state(WORKER).taskDefinition, OLD.worker);
  });
});

describe("judging a deployment", () => {
  const revision = "arn:td/app:10";
  const service = (primary: string, rolloutState: string, running: number, desired: number, extra: Service["deployments"] = []): Service => ({
    desiredCount: desired,
    runningCount: running,
    deployments: [{ status: "PRIMARY", taskDefinition: primary, rolloutState: rolloutState as any }, ...extra],
  });

  it("succeeds only for this revision, completed, with every task running", () => {
    assert.equal(judgeDeploy(revision, service(revision, "COMPLETED", 2, 2), true).state, "done");
    assert.equal(judgeDeploy(revision, service(revision, "IN_PROGRESS", 2, 2), true).state, "waiting");
    assert.equal(judgeDeploy(revision, service(revision, "COMPLETED", 1, 2), true).state, "waiting");
    assert.equal(judgeDeploy(revision, service(revision, "COMPLETED", 0, 0), true).state, "waiting");
  });

  it("fails when ECS went back to another revision, which looks stable", () => {
    assert.equal(judgeDeploy(revision, service("arn:td/app:1", "COMPLETED", 2, 2), true).state, "failed");
    const failed = service("arn:td/app:1", "COMPLETED", 2, 2, [{ status: "INACTIVE", taskDefinition: revision, rolloutState: "FAILED" }]);
    assert.equal(judgeDeploy(revision, failed, false).state, "failed");
  });

  it("does not take a service as brought down to zero before its desired count is zero", () => {
    const before = { taskDefinition: "arn:td/app:1", desiredCount: 0 };
    assert.equal(judgeRestore(before, service(revision, "IN_PROGRESS", 0, 2)).state, "waiting");
    assert.equal(judgeRestore(before, service("arn:td/app:1", "COMPLETED", 0, 0)).state, "done");
  });
});
