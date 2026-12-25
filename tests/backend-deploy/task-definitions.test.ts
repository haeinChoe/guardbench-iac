// Task definition assembly: the exact result, every way input can be wrong, the SSM reads
// and the CLI. The expected values are written by hand from what the old dev Terraform built.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import type { SSMClient } from "@aws-sdk/client-ssm";

import { buildTaskDefinitions, main, parseDevConfig, TARGET_NAMES, CONFIG_SOURCE_KEYS } from "../../scripts/backend-deploy/task-definitions.ts";
import type { EnvironmentMap } from "../../scripts/backend-deploy/task-definitions.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const SHA = "1234567890abcdef1234567890abcdef12345678";
const PREFIX = "/guardbench/dev/backend";
const DB_SECRET = "arn:aws:secretsmanager:ap-northeast-2:111111111111:secret:rds-AbCdEf";
const DB_URL = "jdbc:postgresql://db.example:5432/guardbench?sslmode=require";

const CONFIG = {
  api: { cpu: 512, memory: 1024, desiredCount: 1 },
  worker: { cpu: 512, memory: 1024, workItemsConcurrency: 8 },
};
const MAP = JSON.parse(readFileSync(resolve(ROOT, "deploy/backend/environment.json"), "utf-8")) as EnvironmentMap;

const ENVIRONMENT = {
  container_port: "8080",
  aws_region: "ap-northeast-2",
  classifier_endpoint_name: "classifier-endpoint",
  datasource_url: DB_URL,
  queue_url_resolve: "https://sqs.example/resolve",
  queue_url_work_items: "https://sqs.example/work-items",
  queue_url_run_finalize: "https://sqs.example/run-finalize",
  database_secret_arn: DB_SECRET,
};
const TARGET = {
  "cluster-name": "guardbench-dev",
  "api-service-name": "guardbench-dev-app",
  "worker-service-name": "guardbench-dev-worker",
  "api-task-family": "guardbench-dev-app",
  "worker-task-family": "guardbench-dev-worker",
  "execution-role-arn": "arn:aws:iam::111111111111:role/exec",
  "api-task-role-arn": "arn:aws:iam::111111111111:role/api-task",
  "worker-task-role-arn": "arn:aws:iam::111111111111:role/worker-task",
  "log-group-name": "/ecs/guardbench-dev/app",
  "ecr-repository-url": "111111111111.dkr.ecr.ap-northeast-2.amazonaws.com/guardbench-dev",
  "worker-min-capacity": "2",
};

type Overrides = Record<string, string | undefined>; // undefined removes a value

function build(overrides: { environment?: Overrides; target?: Overrides; map?: EnvironmentMap; sha?: string } = {}) {
  return buildTaskDefinitions({
    config: CONFIG,
    map: overrides.map ?? MAP,
    environment: { ...ENVIRONMENT, ...overrides.environment } as Record<string, string>,
    target: { ...TARGET, ...overrides.target } as Record<string, string>,
    sha: overrides.sha ?? SHA,
  });
}

// Environment entries that come before and after WORKER_ENABLED, in environment.json order.
const BEFORE_ROLE = [
  { name: "SERVER_PORT", value: "8080" },
  { name: "SPRING_DOCKER_COMPOSE_ENABLED", value: "false" },
  { name: "AWS_REGION", value: "ap-northeast-2" },
  { name: "SAGEMAKER_CLASSIFIER_ENDPOINT_NAME", value: "classifier-endpoint" },
  { name: "SQS_ENABLED", value: "true" },
];
const AFTER_ROLE = [
  { name: "SPRING_DATASOURCE_URL", value: DB_URL },
  { name: "GUARDBENCH_SQS_QUEUE_URLS_RESOLVE", value: "https://sqs.example/resolve" },
  { name: "GUARDBENCH_SQS_QUEUE_URLS_WORK_ITEMS", value: "https://sqs.example/work-items" },
  { name: "GUARDBENCH_SQS_QUEUE_URLS_RUN_FINALIZE", value: "https://sqs.example/run-finalize" },
];
const SECRETS = [
  { name: "SPRING_DATASOURCE_USERNAME", valueFrom: `${DB_SECRET}:username::` },
  { name: "SPRING_DATASOURCE_PASSWORD", valueFrom: `${DB_SECRET}:password::` },
];

function expected(role: "api" | "worker") {
  const worker = role === "worker";
  return {
    family: worker ? "guardbench-dev-worker" : "guardbench-dev-app",
    requiresCompatibilities: ["FARGATE"],
    networkMode: "awsvpc",
    cpu: "512",
    memory: "1024",
    runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
    executionRoleArn: "arn:aws:iam::111111111111:role/exec",
    taskRoleArn: worker ? "arn:aws:iam::111111111111:role/worker-task" : "arn:aws:iam::111111111111:role/api-task",
    containerDefinitions: [
      {
        name: "app",
        image: `111111111111.dkr.ecr.ap-northeast-2.amazonaws.com/guardbench-dev:${SHA}`,
        essential: true,
        ...(worker ? {} : { portMappings: [{ containerPort: 8080, protocol: "tcp" }] }),
        environment: worker
          ? [
              ...BEFORE_ROLE,
              { name: "WORKER_ENABLED", value: "true" },
              { name: "GUARDBENCH_WORKER_WORK_ITEMS_CONCURRENCY", value: "8" },
              ...AFTER_ROLE,
              { name: "THC_PATH", value: "/health/worker" },
              { name: "THC_PORT", value: "8080" },
            ]
          : [...BEFORE_ROLE, { name: "WORKER_ENABLED", value: "false" }, ...AFTER_ROLE],
        secrets: SECRETS,
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": "/ecs/guardbench-dev/app",
            "awslogs-region": "ap-northeast-2",
            "awslogs-stream-prefix": worker ? "worker" : "app",
          },
        },
        ...(worker
          ? { healthCheck: { command: ["CMD", "/workspace/health-check"], interval: 10, timeout: 5, retries: 3, startPeriod: 180 } }
          : {}),
      },
    ],
  };
}

describe("task definition assembly", () => {
  it("builds the API and Worker task definitions", () => {
    const result = build();
    assert.deepEqual(result.api, expected("api"));
    assert.deepEqual(result.worker, expected("worker"));
  });

  it("lists every missing or blank value in one error", () => {
    assert.throws(
      () =>
        build({
          environment: { aws_region: undefined, queue_url_resolve: undefined, datasource_url: "   " },
          target: { "log-group-name": undefined, "worker-task-role-arn": "" },
        }),
      (error: Error) =>
        ["environment/aws_region", "environment/queue_url_resolve", "environment/datasource_url", "target/log-group-name", "target/worker-task-role-arn"].every(
          (name) => error.message.includes(name),
        ) && !error.message.includes("cluster-name"),
    );
  });

  it("requires target values the task definitions do not use", () => {
    assert.throws(() => build({ target: { "worker-service-name": " " } }), /target\/worker-service-name/);
  });

  it("rejects a source key that neither dev.json nor SSM has", () => {
    const map = structuredClone(MAP);
    map.environment.push({ name: "EXTRA", from: "not_a_source" });
    assert.throws(() => build({ map }), /environment\/not_a_source/);
  });

  it("rejects a WORKER_ENABLED that is not false for the API and true for the Worker", () => {
    const map = structuredClone(MAP);
    map.environment.find((entry) => entry.name === "WORKER_ENABLED")!.byRole = { api: "true", worker: "true" };
    assert.throws(() => build({ map }), /WORKER_ENABLED for api must be "false"/);
  });

  it("rejects a bad sha, container port or Worker count", () => {
    assert.throws(() => build({ sha: "main" }), /sha must be 40/);
    assert.throws(() => build({ environment: { container_port: "http" } }), /container_port must be a positive integer/);
    assert.throws(() => build({ target: { "worker-min-capacity": "0" } }), /worker-min-capacity must be a positive integer/);
  });

  it("checks dev.json keys and values", () => {
    assert.deepEqual(parseDevConfig(CONFIG), CONFIG);
    const bad = { api: { cpu: 0, memory: "1024", desiredCount: 1, extra: 1 }, worker: { cpu: 512, memory: 1024 }, other: {} };
    assert.throws(
      () => parseDevConfig(bad),
      (error: Error) =>
        ["unknown key other", "unknown key api.extra", "api.cpu must be", "api.memory must be", "worker.workItemsConcurrency must be"].every(
          (part) => error.message.includes(part),
        ),
    );
  });
});

/** SSM with GetParametersByPath only: children of two allowed paths, a few per page. */
function fakeSsm(values: Record<string, string>, pageSize: number) {
  const paths: string[] = [];
  const ssm = {
    async send(command: any) {
      const { Path, NextToken } = command.input;
      paths.push(Path);
      if (![`${PREFIX}/environment`, `${PREFIX}/target`].includes(Path)) {
        throw Object.assign(new Error(`not allowed to read ${Path}`), { name: "AccessDeniedException" });
      }
      const names = Object.keys(values).filter((name) => name.startsWith(`${Path}/`)).sort();
      const start = Number(NextToken ?? 0);
      const page = names.slice(start, start + pageSize);
      return {
        Parameters: page.map((name) => ({ Name: name, Value: values[name] })),
        NextToken: start + pageSize < names.length ? String(start + pageSize) : undefined,
      };
    },
  };
  return { paths, client: ssm as unknown as SSMClient };
}

function allParameters(): Record<string, string> {
  return {
    ...Object.fromEntries(Object.entries(ENVIRONMENT).map(([name, value]) => [`${PREFIX}/environment/${name}`, value])),
    ...Object.fromEntries(Object.entries(TARGET).map(([name, value]) => [`${PREFIX}/target/${name}`, value])),
  };
}

function outputPath(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "backend-task-definitions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "nested", "deploy-input.json");
}

describe("task definition CLI", () => {
  const devConfig = parseDevConfig(JSON.parse(readFileSync(resolve(ROOT, "deploy/backend/dev.json"), "utf-8")));
  const args = (output: string) => ["--sha", SHA, "--parameter-prefix", PREFIX, "--output", output];

  it("reads every page of both child paths and writes the deploy input", async (t) => {
    const ssm = fakeSsm(allParameters(), 3);
    const output = outputPath(t);
    assert.equal(await main(args(output), { ssm: ssm.client }), 0);

    assert.ok(ssm.paths.every((path) => path.startsWith(`${PREFIX}/environment`) || path.startsWith(`${PREFIX}/target`)));
    assert.equal(ssm.paths.length, 3 + 4); // 8 environment values and 11 target values, 3 per page

    const result = JSON.parse(readFileSync(output, "utf-8"));
    assert.deepEqual(result.desiredCounts, { api: devConfig.api.desiredCount, worker: 2 });
    assert.deepEqual(result.targets, {
      clusterName: "guardbench-dev",
      apiServiceName: "guardbench-dev-app",
      workerServiceName: "guardbench-dev-worker",
      apiTaskFamily: "guardbench-dev-app",
      workerTaskFamily: "guardbench-dev-worker",
      executionRoleArn: "arn:aws:iam::111111111111:role/exec",
      apiTaskRoleArn: "arn:aws:iam::111111111111:role/api-task",
      workerTaskRoleArn: "arn:aws:iam::111111111111:role/worker-task",
      logGroupName: "/ecs/guardbench-dev/app",
      ecrRepositoryUrl: "111111111111.dkr.ecr.ap-northeast-2.amazonaws.com/guardbench-dev",
    });
    assert.equal(result.taskDefinitions.api.containerDefinitions[0].image, expected("api").containerDefinitions[0].image);
    assert.equal(result.taskDefinitions.worker.containerDefinitions[0].healthCheck.startPeriod, 180);
  });

  it("writes no file when a value is missing", async (t) => {
    const values = allParameters();
    delete values[`${PREFIX}/target/worker-min-capacity`];
    const output = outputPath(t);
    await assert.rejects(main(args(output), { ssm: fakeSsm(values, 10).client }), /target\/worker-min-capacity/);
    assert.equal(existsSync(output), false);
  });
});

describe("SSM names", () => {
  const terraform = readFileSync(resolve(ROOT, "terraform/dev/backend-deploy.tf"), "utf-8");

  function names(resource: string): string[] {
    const block = terraform.split(`resource "aws_ssm_parameter" "${resource}"`)[1].split("for_each = {")[1].split("\n  }")[0];
    return [...block.matchAll(/^\s*"([a-z_-]+)"\s*=/gm)].map((match) => match[1]).sort();
  }

  it("match the names Terraform writes", () => {
    assert.match(terraform, /backend_parameter_prefix = "\/\$\{var\.project\}\/\$\{var\.environment\}\/backend"/);
    assert.match(terraform, /\$\{local\.backend_parameter_prefix\}\/environment\/\$\{each\.key\}/);
    assert.match(terraform, /\$\{local\.backend_parameter_prefix\}\/target\/\$\{each\.key\}/);
    assert.deepEqual(names("backend_deploy_target"), [...TARGET_NAMES].sort());

    const sourceKeys = new Set([
      ...MAP.environment.flatMap((entry) => (entry.from ? [entry.from] : [])),
      ...MAP.secrets.map((entry) => entry.from),
    ]);
    assert.deepEqual(names("backend_deploy_environment"), [...sourceKeys].filter((key) => !CONFIG_SOURCE_KEYS.includes(key)).sort());
  });
});
