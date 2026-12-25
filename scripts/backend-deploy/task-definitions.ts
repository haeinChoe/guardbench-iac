// Assemble the API and Worker task definitions from deploy/backend/dev.json, the shared
// environment map and the SSM parameters Terraform recorded (ADR 0004). Nothing is registered here.

import { GetParametersByPathCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { RegisterTaskDefinitionCommandInput } from "@aws-sdk/client-ecs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { assertSha } from "../deploy/common.ts";
import { describeError, isObject, parseCli, requiredString, withUsageErrors, writeJson } from "../performance/common.ts";

export type Role = "api" | "worker";
export type Parameters = Record<string, string>;

export interface DevConfig {
  api: { cpu: number; memory: number; desiredCount: number };
  worker: { cpu: number; memory: number; workItemsConcurrency: number };
}

export interface EnvironmentMap {
  environment: { name: string; value?: string; from?: string; byRole?: Partial<Record<Role, string>>; roles?: Role[] }[];
  secrets: { name: string; from: string; jsonKey: string; roles?: Role[] }[];
}

export interface TaskDefinitions {
  api: RegisterTaskDefinitionCommandInput;
  worker: RegisterTaskDefinitionCommandInput;
}

export interface BackendDeployInput {
  targets: Record<string, string>;
  desiredCounts: { api: number; worker: number };
  taskDefinitions: TaskDefinitions;
}

const ROLES: Role[] = ["api", "worker"];
const ROOT = resolve(import.meta.dirname, "../..");

/** Terraform writes these under <prefix>/environment and <prefix>/target. */
export const ENVIRONMENT_PATH = "environment";
export const TARGET_PATH = "target";
/** Source keys that come from dev.json instead of SSM. */
export const CONFIG_SOURCE_KEYS = ["work_items_concurrency"];
export const TARGET_NAMES = [
  "cluster-name",
  "api-service-name",
  "worker-service-name",
  "api-task-family",
  "worker-task-family",
  "execution-role-arn",
  "api-task-role-arn",
  "worker-task-role-arn",
  "log-group-name",
  "ecr-repository-url",
  "worker-min-capacity",
];

const DEV_CONFIG_SHAPE = { api: ["cpu", "memory", "desiredCount"], worker: ["cpu", "memory", "workItemsConcurrency"] };

// The Worker health check; its variables stay out of environment.json so the performance
// experiment does not get them.
const HEALTH_CHECK = {
  command: ["CMD", "/workspace/health-check"],
  interval: 10,
  timeout: 5,
  retries: 3,
  startPeriod: 180,
};

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === "";
}

export function parseDevConfig(raw: unknown): DevConfig {
  if (!isObject(raw)) {
    throw new Error("dev.json must be a JSON object");
  }
  const problems = Object.keys(raw)
    .filter((key) => !(key in DEV_CONFIG_SHAPE))
    .map((key) => `unknown key ${key}`);
  for (const [role, keys] of Object.entries(DEV_CONFIG_SHAPE)) {
    const section = raw[role];
    if (!isObject(section)) {
      problems.push(`${role} must be an object`);
      continue;
    }
    problems.push(...Object.keys(section).filter((key) => !keys.includes(key)).map((key) => `unknown key ${role}.${key}`));
    problems.push(...keys.filter((key) => !isPositiveInteger(section[key])).map((key) => `${role}.${key} must be a positive integer`));
  }
  if (problems.length > 0) {
    throw new Error(`dev.json is invalid: ${problems.join("; ")}`);
  }
  return raw as unknown as DevConfig;
}

interface BuildInput {
  config: DevConfig;
  map: EnvironmentMap;
  /** SSM values under <prefix>/environment and <prefix>/target, keyed by the last path part. */
  environment: Parameters;
  target: Parameters;
  sha: string;
}

export function buildTaskDefinitions({ config, map, environment, target, sha }: BuildInput): TaskDefinitions {
  assertSha(sha);
  const sources: Record<string, string | undefined> = {
    ...environment,
    work_items_concurrency: String(config.worker.workItemsConcurrency),
  };
  const missing = new Set<string>();
  const need = (label: string, value: string | undefined): string => {
    if (isBlank(value)) {
      missing.add(label);
    }
    return value ?? "";
  };
  const source = (key: string) =>
    need(CONFIG_SOURCE_KEYS.includes(key) ? `dev.json ${key}` : `${ENVIRONMENT_PATH}/${key}`, sources[key]);

  // Every target name is required, even those the task definitions do not use.
  const targets = Object.fromEntries(TARGET_NAMES.map((name) => [name, need(`${TARGET_PATH}/${name}`, target[name])]));
  const containerPort = source("container_port");
  const region = source("aws_region");

  const entriesFor = <T extends { roles?: Role[] }>(entries: T[], role: Role) =>
    entries.filter((entry) => entry.roles === undefined || entry.roles.includes(role));

  const containerEnvironment = (role: Role) =>
    entriesFor(map.environment, role).map((entry) => ({
      name: entry.name,
      value:
        entry.value !== undefined ? entry.value : entry.from !== undefined ? source(entry.from) : (entry.byRole?.[role] ?? ""),
    }));
  const containerSecrets = (role: Role) =>
    entriesFor(map.secrets, role).map((entry) => ({
      name: entry.name,
      valueFrom: `${source(entry.from)}:${entry.jsonKey}::`,
    }));

  const environments = Object.fromEntries(ROLES.map((role) => [role, containerEnvironment(role)])) as Record<
    Role,
    { name: string; value: string }[]
  >;
  const secrets = Object.fromEntries(ROLES.map((role) => [role, containerSecrets(role)])) as Record<
    Role,
    { name: string; valueFrom: string }[]
  >;

  const problems: string[] = [];
  if (missing.size > 0) {
    problems.push(`missing or empty values: ${[...missing].join(", ")}`);
  }
  for (const [role, expected] of [["api", "false"], ["worker", "true"]] as const) {
    const actual = environments[role].find((entry) => entry.name === "WORKER_ENABLED")?.value;
    if (actual !== expected) problems.push(`WORKER_ENABLED for ${role} must be "${expected}", got ${JSON.stringify(actual)}`);
  }
  if (!missing.has(`${TARGET_PATH}/worker-min-capacity`) && !isPositiveInteger(Number(targets["worker-min-capacity"]))) {
    problems.push(`${TARGET_PATH}/worker-min-capacity must be a positive integer`);
  }
  if (!missing.has(`${ENVIRONMENT_PATH}/container_port`) && !isPositiveInteger(Number(containerPort))) {
    problems.push(`${ENVIRONMENT_PATH}/container_port must be a positive integer`);
  }
  if (problems.length > 0) {
    throw new Error(`Cannot assemble task definitions: ${problems.join("; ")}`);
  }

  const definition = (role: Role): RegisterTaskDefinitionCommandInput => ({
    family: targets[`${role}-task-family`],
    requiresCompatibilities: ["FARGATE"],
    networkMode: "awsvpc",
    cpu: String(config[role].cpu),
    memory: String(config[role].memory),
    runtimePlatform: { cpuArchitecture: "X86_64", operatingSystemFamily: "LINUX" },
    executionRoleArn: targets["execution-role-arn"],
    taskRoleArn: targets[`${role}-task-role-arn`],
    containerDefinitions: [
      {
        name: "app",
        image: `${targets["ecr-repository-url"]}:${sha}`,
        essential: true,
        ...(role === "api" ? { portMappings: [{ containerPort: Number(containerPort), protocol: "tcp" as const }] } : {}),
        environment:
          role === "worker"
            ? [...environments.worker, { name: "THC_PATH", value: "/health/worker" }, { name: "THC_PORT", value: containerPort }]
            : environments.api,
        secrets: secrets[role],
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": targets["log-group-name"],
            "awslogs-region": region,
            "awslogs-stream-prefix": role === "api" ? "app" : "worker",
          },
        },
        ...(role === "worker" ? { healthCheck: { ...HEALTH_CHECK } } : {}),
      },
    ],
  });

  return { api: definition("api"), worker: definition("worker") };
}

function camelCase(name: string): string {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

export function buildOutput(input: BuildInput): BackendDeployInput {
  const taskDefinitions = buildTaskDefinitions(input);
  return {
    targets: Object.fromEntries(
      TARGET_NAMES.filter((name) => name !== "worker-min-capacity").map((name) => [camelCase(name), input.target[name]]),
    ),
    desiredCounts: { api: input.config.api.desiredCount, worker: Number(input.target["worker-min-capacity"]) },
    taskDefinitions,
  };
}

/** Read every parameter directly under `path`; GetParametersByPath returns 10 at a time. */
async function readParametersUnder(ssm: SSMClient, path: string): Promise<Parameters> {
  const values: Parameters = {};
  let token: string | undefined;
  do {
    const response = await ssm.send(new GetParametersByPathCommand({ Path: path, NextToken: token }));
    for (const parameter of response.Parameters ?? []) {
      if (parameter.Name !== undefined && parameter.Value !== undefined) {
        values[parameter.Name.slice(parameter.Name.lastIndexOf("/") + 1)] = parameter.Value;
      }
    }
    token = response.NextToken;
  } while (token);
  return values;
}

/** The parent path is not readable by the deploy role, so read the two child paths. */
export async function readParameters(ssm: SSMClient, prefix: string) {
  const base = prefix.replace(/\/+$/, "");
  return {
    environment: await readParametersUnder(ssm, `${base}/${ENVIRONMENT_PATH}`),
    target: await readParametersUnder(ssm, `${base}/${TARGET_PATH}`),
  };
}

export async function main(argv: string[], deps: { ssm: SSMClient }): Promise<number> {
  const args = parseCli(argv, { sha: requiredString, "parameter-prefix": requiredString, output: requiredString });
  const config = parseDevConfig(JSON.parse(readFileSync(resolve(ROOT, "deploy/backend/dev.json"), "utf-8")));
  const map = JSON.parse(readFileSync(resolve(ROOT, "deploy/backend/environment.json"), "utf-8")) as EnvironmentMap;
  const parameters = await readParameters(deps.ssm, args["parameter-prefix"]);
  // The file is written only after everything has been checked.
  writeJson(args.output, buildOutput({ config, map, ...parameters, sha: args.sha }));
  return 0;
}

if (import.meta.main) {
  const ssm = new SSMClient({});
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), { ssm }));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  } finally {
    ssm.destroy();
  }
}
