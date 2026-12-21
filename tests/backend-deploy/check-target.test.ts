// check-target against a fake ECS and a fake GitHub. It must only read.

import type { ECSClient } from "@aws-sdk/client-ecs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkTarget, MIGRATION_DIRECTORY, WORKER_HEALTH_CHECK_COMMIT } from "../../scripts/backend-deploy/check-target.ts";
import type { BackendDeployInput } from "../../scripts/backend-deploy/task-definitions.ts";
import type { GitHubApi } from "../../scripts/deploy/common.ts";

const TARGET = "a".repeat(40);
const OLD = "b".repeat(40);
const IMAGE = `registry/guardbench-dev:${TARGET}`;
const API = "guardbench-dev-app";
const WORKER = "guardbench-dev-worker";

function assembled(image = IMAGE): BackendDeployInput {
  const definition = { containerDefinitions: [{ name: "app", image }] };
  return {
    targets: { clusterName: "guardbench-dev", apiServiceName: API, workerServiceName: WORKER },
    desiredCounts: { api: 1, worker: 2 },
    taskDefinitions: { api: definition, worker: definition },
  } as unknown as BackendDeployInput;
}

interface ServiceState {
  desiredCount: number;
  runningCount: number;
  image: string;
}

function fakeEcs(services: Record<string, ServiceState>) {
  const calls: string[] = [];
  const client = {
    async send(command: any) {
      const name: string = command.constructor.name;
      calls.push(name);
      if (name === "DescribeServicesCommand") {
        return {
          services: Object.entries(services).map(([serviceName, state]) => ({
            serviceName,
            status: "ACTIVE",
            taskDefinition: `td/${serviceName}:1`,
            desiredCount: state.desiredCount,
            runningCount: state.runningCount,
          })),
        };
      }
      if (name === "DescribeTaskDefinitionCommand") {
        const serviceName = String(command.input.taskDefinition).replace(/^td\//, "").replace(/:1$/, "");
        return { taskDefinition: { containerDefinitions: [{ image: services[serviceName].image }] } };
      }
      throw new Error(`${name} is not a read`);
    },
  };
  return { client: client as unknown as ECSClient, calls };
}

const up = (commit: string): ServiceState => ({ desiredCount: 1, runningCount: 1, image: `registry/guardbench-dev:${commit}` });
const down: ServiceState = { desiredCount: 0, runningCount: 0, image: "unused" };

/** `migrations` maps a commit to the file names in its migration directory. */
function fakeGithub(compare: string, migrations: Record<string, string[]>) {
  const paths: string[] = [];
  const github: GitHubApi = {
    async request(_method, path) {
      paths.push(path);
      if (path.includes("/compare/")) {
        assert.ok(path.includes(`/compare/${WORKER_HEALTH_CHECK_COMMIT}...${TARGET}`));
        return { status: compare };
      }
      const commit = path.split("?ref=")[1];
      assert.ok(path.includes(`/contents/${MIGRATION_DIRECTORY}?ref=`));
      return (migrations[commit] ?? []).map((name) => ({ name, type: "file" }));
    },
  };
  return { github, paths };
}

async function check(
  services: Record<string, ServiceState>,
  migrations: Record<string, string[]>,
  { image = IMAGE, compare = "ahead" } = {},
) {
  const ecs = fakeEcs(services);
  const hub = fakeGithub(compare, migrations);
  const logs: string[] = [];
  const result = checkTarget({ sha: TARGET, input: assembled(), image }, { ecs: ecs.client, github: hub.github, log: (line) => logs.push(line) });
  return { result, ecs, hub, logs };
}

describe("check-target", () => {
  it("fails when a task definition does not use the image the image workflow returned", async () => {
    const { result, ecs } = await check({ [API]: up(OLD), [WORKER]: up(OLD) }, {}, { image: `registry/guardbench-dev:${OLD}` });
    await assert.rejects(result, /task definition uses/);
    assert.deepEqual(ecs.calls, []);
  });

  it("fails for a commit without the Worker health check and accepts the first one and later ones", async () => {
    for (const status of ["behind", "diverged"]) {
      const { result } = await check({ [API]: down, [WORKER]: down }, {}, { compare: status });
      await assert.rejects(result, /no Worker health check/);
    }
    for (const status of ["identical", "ahead"]) {
      const { result } = await check({ [API]: down, [WORKER]: down }, {}, { compare: status });
      await result;
    }
  });

  it("skips the migration comparison when both services are down", async () => {
    const { result, hub, logs } = await check({ [API]: down, [WORKER]: down }, {});
    await result;
    assert.match(logs.join("\n"), /Neither service is up/);
    assert.equal(hub.paths.length, 1, "only the health check comparison");
  });

  it("passes at the same or a higher migration version, and fails at a lower one", async () => {
    const services = { [API]: up(OLD), [WORKER]: up(OLD) };
    for (const [target, running] of [[["V2__a.sql"], ["V1__a.sql", "V2__b.sql"]], [["V3__a.sql"], ["V2__a.sql"]]]) {
      const { result } = await check(services, { [TARGET]: target, [OLD]: running });
      await result;
    }
    const { result, ecs } = await check(services, { [TARGET]: ["V1__a.sql"], [OLD]: ["V1__a.sql", "V2__b.sql"] });
    await assert.rejects(result, (error: Error) => /is 1, lower than 2/.test(error.message) && /docs\/backend-deploy\.md/.test(error.message));
    assert.deepEqual([...new Set(ecs.calls)].sort(), ["DescribeServicesCommand", "DescribeTaskDefinitionCommand"]);
  });

  it("compares with the highest version when the two services run different commits", async () => {
    const { result } = await check(
      { [API]: up(OLD), [WORKER]: up("c".repeat(40)) },
      { [TARGET]: ["V2__a.sql"], [OLD]: ["V1__a.sql"], ["c".repeat(40)]: ["V3__a.sql"] },
    );
    await assert.rejects(result, /is 2, lower than 3/);
  });

  it("reads the highest V<number>__*.sql and fails when there is none", async () => {
    const files = ["V2__a.sql", "V10__b.sql", "R__repeatable.sql", "V3_wrong.sql", "README.md"];
    const { result } = await check({ [API]: up(OLD), [WORKER]: down }, { [TARGET]: files, [OLD]: ["V10__b.sql"] });
    await result;
    const none = await check({ [API]: up(OLD), [WORKER]: down }, { [TARGET]: ["R__x.sql"], [OLD]: ["V1__a.sql"] });
    await assert.rejects(none.result, /no migration file/);
  });

  it("stops when the running image tag is not a commit", async () => {
    const { result } = await check({ [API]: { ...up(OLD), image: "registry/guardbench-dev:latest" }, [WORKER]: down }, { [TARGET]: ["V1__a.sql"] });
    await assert.rejects(result, /sha must be 40 lowercase/);
  });
});
