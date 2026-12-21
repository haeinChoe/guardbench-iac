// Validates the shared Backend environment map and checks that performance-experiment reads it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MAP_PATH = resolve(REPO_ROOT, "deploy/backend/environment.json");
const PERF_DIR = resolve(REPO_ROOT, "terraform/performance-experiment");

const VALID_ROLES = ["api", "worker"] as const;
type Role = (typeof VALID_ROLES)[number];

const VALUE_KINDS = ["value", "from", "byRole"] as const;
const ENV_ENTRY_KEYS = new Set(["name", "value", "from", "byRole", "roles"]);
const SECRET_ENTRY_KEYS = new Set(["name", "from", "jsonKey", "roles"]);

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/;
const SOURCE_KEY_RE = /^[a-z][a-z0-9_]*$/;
const SECRET_NAME_RE = /PASSWORD|SECRET|TOKEN|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL/i;
const SENSITIVE_OR_ENV_VALUE_RE = /arn:aws|jdbc:|https?:\/\/|AKIA[0-9A-Z]{16}|-----BEGIN/i;

const EXCLUDED_NAMES = [
  "SAGEMAKER_CLASSIFIER_SYSTEM_PROMPT",
  "SAGEMAKER_CLASSIFIER_USER_PROMPT_TEMPLATE",
  "SPRING_APPLICATION_JSON",
];

interface EnvironmentEntry {
  name: string;
  value?: string;
  from?: string;
  byRole?: Partial<Record<Role, string>>;
  roles?: Role[];
}

interface SecretEntry {
  name: string;
  from: string;
  jsonKey: string;
  roles?: Role[];
}

interface EnvironmentMap {
  environment: EnvironmentEntry[];
  secrets: SecretEntry[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, label: string): string {
  assert.equal(typeof value, "string", `${label} must be a string`);
  assert.ok((value as string).length > 0, `${label} must not be empty`);
  return value as string;
}

function validateRoles(roles: unknown, label: string): Role[] {
  if (roles === undefined) {
    return [...VALID_ROLES];
  }
  assert.ok(Array.isArray(roles) && roles.length > 0, `${label}.roles must be a non-empty array`);
  const seen = new Set<string>();
  for (const role of roles) {
    assert.ok(
      typeof role === "string" && (VALID_ROLES as readonly string[]).includes(role),
      `${label}.roles contains invalid role: ${String(role)}`,
    );
    assert.ok(!seen.has(role), `${label}.roles must not repeat role: ${role}`);
    seen.add(role);
  }
  return roles as Role[];
}

function validateEnvironmentMap(raw: unknown): EnvironmentMap {
  assert.ok(isPlainObject(raw), "environment map must be a JSON object");
  assert.deepEqual(Object.keys(raw).sort(), ["environment", "secrets"], "top-level keys must be environment and secrets");
  assert.ok(Array.isArray(raw.environment) && raw.environment.length > 0, "environment must be a non-empty array");
  assert.ok(Array.isArray(raw.secrets) && raw.secrets.length > 0, "secrets must be a non-empty array");

  const seenNames = new Set<string>();

  for (const [index, entry] of raw.environment.entries()) {
    const label = `environment[${index}]`;
    assert.ok(isPlainObject(entry), `${label} must be an object`);
    for (const key of Object.keys(entry)) {
      assert.ok(ENV_ENTRY_KEYS.has(key), `${label} has unknown key: ${key}`);
    }

    const name = assertNonEmptyString(entry.name, `${label}.name`);
    assert.match(name, ENV_NAME_RE, `${label}.name must be an uppercase env name`);
    assert.ok(!seenNames.has(name), `duplicate variable name: ${name}`);
    seenNames.add(name);

    assert.ok(!EXCLUDED_NAMES.includes(name), `${name} must not be in environment.json`);
    assert.doesNotMatch(name, SECRET_NAME_RE, `${name} looks like a secret and must use secrets`);

    const applicableRoles = validateRoles(entry.roles, label);
    const presentKinds = VALUE_KINDS.filter((kind) => entry[kind] !== undefined);
    assert.equal(
      presentKinds.length,
      1,
      `${label} (${name}) must specify exactly one of value, from, byRole (got: ${presentKinds.join(", ") || "none"})`,
    );

    const kind = presentKinds[0];
    if (kind === "value") {
      const value = assertNonEmptyString(entry.value, `${label}.value`);
      assert.doesNotMatch(value, SENSITIVE_OR_ENV_VALUE_RE, `${label}.value must not contain a secret or environment value`);
    } else if (kind === "from") {
      const sourceKey = assertNonEmptyString(entry.from, `${label}.from`);
      assert.match(sourceKey, SOURCE_KEY_RE, `${label}.from must be a snake_case key`);
    } else {
      assert.ok(isPlainObject(entry.byRole), `${label}.byRole must be an object`);
      const roleKeys = Object.keys(entry.byRole);
      for (const roleKey of roleKeys) {
        assert.ok(
          (VALID_ROLES as readonly string[]).includes(roleKey),
          `${label}.byRole has invalid role: ${roleKey}`,
        );
        const roleValue = assertNonEmptyString(entry.byRole[roleKey], `${label}.byRole.${roleKey}`);
        assert.doesNotMatch(
          roleValue,
          SENSITIVE_OR_ENV_VALUE_RE,
          `${label}.byRole.${roleKey} must not contain a secret or environment value`,
        );
      }
      assert.deepEqual(
        [...roleKeys].sort(),
        [...applicableRoles].sort(),
        `${label}.byRole keys must match applicable roles`,
      );
    }
  }

  for (const [index, entry] of raw.secrets.entries()) {
    const label = `secrets[${index}]`;
    assert.ok(isPlainObject(entry), `${label} must be an object`);
    for (const key of Object.keys(entry)) {
      assert.ok(SECRET_ENTRY_KEYS.has(key), `${label} has unknown key: ${key}`);
    }

    const name = assertNonEmptyString(entry.name, `${label}.name`);
    assert.match(name, ENV_NAME_RE, `${label}.name must be an uppercase env name`);
    assert.ok(!seenNames.has(name), `duplicate variable name: ${name}`);
    seenNames.add(name);

    validateRoles(entry.roles, label);
    const sourceKey = assertNonEmptyString(entry.from, `${label}.from`);
    assert.match(sourceKey, SOURCE_KEY_RE, `${label}.from must be a snake_case key`);
    assertNonEmptyString(entry.jsonKey, `${label}.jsonKey`);
  }

  const parsed = raw as unknown as EnvironmentMap;
  const workerEnabled = parsed.environment.find((entry) => entry.name === "WORKER_ENABLED");
  assert.ok(workerEnabled, "WORKER_ENABLED must be defined");
  assert.equal(workerEnabled.roles, undefined, "WORKER_ENABLED must apply to both roles");
  assert.deepEqual(workerEnabled.byRole, { api: "false", worker: "true" });

  return parsed;
}

describe("backend environment map", () => {
  const rawMap: unknown = JSON.parse(readFileSync(MAP_PATH, "utf-8"));
  const validMap = validateEnvironmentMap(rawMap);

  it("passes all format and content rules for deploy/backend/environment.json", () => {
    const fromKeys = new Set([
      ...validMap.environment.flatMap((entry) => (entry.from ? [entry.from] : [])),
      ...validMap.secrets.map((entry) => entry.from),
    ]);
    assert.deepEqual(
      [...fromKeys].sort(),
      [
        "aws_region",
        "classifier_endpoint_name",
        "container_port",
        "database_secret_arn",
        "datasource_url",
        "queue_url_resolve",
        "queue_url_run_finalize",
        "queue_url_work_items",
        "work_items_concurrency",
      ],
    );
  });

  it("rejects duplicate names, invalid value kinds, invalid roles, secrets in environment, and wrong WORKER_ENABLED", () => {
    const clone = (): EnvironmentMap => structuredClone(validMap);

    const dupEnv = clone();
    dupEnv.environment.push({ name: "SQS_ENABLED", value: "true" });
    assert.throws(() => validateEnvironmentMap(dupEnv), /duplicate variable name/);

    const dupAcross = clone();
    dupAcross.secrets.push({ name: "SERVER_PORT", from: "database_secret_arn", jsonKey: "port" });
    assert.throws(() => validateEnvironmentMap(dupAcross), /duplicate variable name/);

    const noKind = clone();
    noKind.environment.push({ name: "NO_VALUE" });
    assert.throws(() => validateEnvironmentMap(noKind), /exactly one of value, from, byRole/);

    const twoKinds = clone();
    twoKinds.environment.push({ name: "TWO_KINDS", value: "x", from: "aws_region" });
    assert.throws(() => validateEnvironmentMap(twoKinds), /exactly one of value, from, byRole/);

    const badRole = clone();
    badRole.environment.push({ name: "BAD_ROLE", value: "1", roles: ["admin" as Role] });
    assert.throws(() => validateEnvironmentMap(badRole), /invalid role/);

    const secretInEnv = clone();
    secretInEnv.environment.push({ name: "DB_PASSWORD", value: "plain" });
    assert.throws(() => validateEnvironmentMap(secretInEnv), /looks like a secret/);

    const arnInValue = clone();
    arnInValue.environment.push({ name: "SOME_TARGET", value: "arn:aws:secretsmanager:ap-northeast-2:123456789012:secret:db" });
    assert.throws(() => validateEnvironmentMap(arnInValue), /must not contain a secret or environment value/);

    const badWorker = clone();
    const entry = badWorker.environment.find((item) => item.name === "WORKER_ENABLED");
    assert.ok(entry);
    entry.byRole = { api: "true", worker: "true" };
    assert.throws(() => validateEnvironmentMap(badWorker));
  });

  it("is read by terraform/performance-experiment without fallback lookups or prompt variables", () => {
    const ecsTf = readFileSync(resolve(PERF_DIR, "ecs.tf"), "utf-8");
    const variablesTf = readFileSync(resolve(PERF_DIR, "variables.tf"), "utf-8");
    const tfvarsExample = readFileSync(resolve(PERF_DIR, "terraform.tfvars.example"), "utf-8");

    assert.match(ecsTf, /jsondecode\(file\("\$\{path\.module\}\/\.\.\/\.\.\/deploy\/backend\/environment\.json"\)\)/);
    assert.doesNotMatch(ecsTf, /\b(lookup|try)\s*\(/, "ecs.tf must not fall back on missing keys");
    assert.match(ecsTf, /name\s*=\s*"SPRING_APPLICATION_JSON"/);

    // Every source key declared in environment.json must exist in backend_environment_values.
    const valuesBlockMatch = ecsTf.match(/backend_environment_values\s*=\s*\{([\s\S]*?)\n\s*\}/);
    assert.ok(valuesBlockMatch, "ecs.tf must define backend_environment_values");
    const declaredKeys = new Set(
      [...valuesBlockMatch[1].matchAll(/^\s*([a-z][a-z0-9_]*)\s*=/gm)].map((match) => match[1]),
    );
    const neededKeys = new Set([
      ...validMap.environment.flatMap((entry) => (entry.from ? [entry.from] : [])),
      ...validMap.secrets.map((entry) => entry.from),
    ]);
    assert.deepEqual([...declaredKeys].sort(), [...neededKeys].sort());

    const combined = [ecsTf, variablesTf, tfvarsExample].join("\n");
    for (const removed of [
      "sagemaker_classifier_system_prompt",
      "sagemaker_classifier_user_prompt_template",
      "SAGEMAKER_CLASSIFIER_SYSTEM_PROMPT",
      "SAGEMAKER_CLASSIFIER_USER_PROMPT_TEMPLATE",
    ]) {
      assert.ok(!combined.includes(removed), `performance-experiment must not reference ${removed}`);
    }
  });
});
