// Checks that terraform/dev keeps only the ECS service skeleton and SSM deploy parameters.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const MAP_PATH = resolve(REPO_ROOT, "deploy/backend/environment.json");
const DEV_DIR = resolve(REPO_ROOT, "terraform/dev");

interface EnvironmentMap {
  environment: Array<{ name: string; from?: string }>;
  secrets: Array<{ name: string; from: string }>;
}

function extractBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  assert.ok(match, `Missing block matching ${headerPattern}`);
  const openBraceIndex = source.indexOf("{", match.index + match[0].length - 1);
  assert.notEqual(openBraceIndex, -1, `Missing opening brace for ${headerPattern}`);

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }

    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBraceIndex + 1, i);
      }
    }
  }

  assert.fail(`Unclosed block matching ${headerPattern}`);
}

function extractMapKeys(mapBody: string): string[] {
  return [...mapBody.matchAll(/^\s*"([^"]+)"\s*=/gm)].map((match) => match[1]);
}

describe("dev backend terraform contract", () => {
  const envMap: EnvironmentMap = JSON.parse(readFileSync(MAP_PATH, "utf-8"));
  const ecsTf = readFileSync(resolve(DEV_DIR, "ecs.tf"), "utf-8");
  const backendDeployTf = readFileSync(resolve(DEV_DIR, "backend-deploy.tf"), "utf-8");

  it("matches SSM environment keys to environment.json source keys minus work_items_concurrency", () => {
    const expectedKeys = new Set([
      ...envMap.environment.flatMap((entry) => (entry.from ? [entry.from] : [])),
      ...envMap.secrets.map((entry) => entry.from),
    ]);
    expectedKeys.delete("work_items_concurrency");

    assert.match(
      backendDeployTf,
      /backend_parameter_prefix\s*=\s*"\/\$\{var\.project\}\/\$\{var\.environment\}\/backend"/,
    );

    const envResource = extractBlock(
      backendDeployTf,
      /resource\s+"aws_ssm_parameter"\s+"backend_deploy_environment"\s*\{/,
    );
    const forEachBody = extractBlock(envResource, /for_each\s*=\s*\{/);
    const actualKeys = extractMapKeys(forEachBody);

    assert.deepEqual([...actualKeys].sort(), [...expectedKeys].sort());
    assert.match(envResource, /name\s*=\s*"\$\{local\.backend_parameter_prefix\}\/environment\/\$\{each\.key\}"/);
    assert.match(envResource, /type\s*=\s*"String"/);
    assert.match(
      forEachBody,
      /"datasource_url"\s*=\s*"jdbc:postgresql:\/\/\$\{aws_db_instance\.app\.address\}:\$\{var\.db_port\}\/guardbench\?sslmode=require"/,
    );
    assert.match(
      forEachBody,
      /"database_secret_arn"\s*=\s*aws_db_instance\.app\.master_user_secret\[0\]\.secret_arn\s*$/m,
    );
  });

  it("declares all expected SSM target parameters as String", () => {
    const targetResource = extractBlock(
      backendDeployTf,
      /resource\s+"aws_ssm_parameter"\s+"backend_deploy_target"\s*\{/,
    );
    const forEachBody = extractBlock(targetResource, /for_each\s*=\s*\{/);
    const actualKeys = extractMapKeys(forEachBody);

    assert.deepEqual(
      [...actualKeys].sort(),
      [
        "api-service-name",
        "api-task-family",
        "api-task-role-arn",
        "cluster-name",
        "ecr-repository-url",
        "execution-role-arn",
        "log-group-name",
        "worker-min-capacity",
        "worker-service-name",
        "worker-task-family",
        "worker-task-role-arn",
      ],
    );
    assert.match(targetResource, /name\s*=\s*"\$\{local\.backend_parameter_prefix\}\/target\/\$\{each\.key\}"/);
    assert.match(targetResource, /type\s*=\s*"String"/);
  });

  it("creates both ECS services with desired_count = 0 and ignores task_definition and desired_count", () => {
    for (const serviceName of ["app", "worker"]) {
      const serviceBlock = extractBlock(
        ecsTf,
        new RegExp(`resource\\s+"aws_ecs_service"\\s+"${serviceName}"\\s*\\{`),
      );
      assert.match(serviceBlock, /\bdesired_count\s*=\s*0\b/, `${serviceName} must start with desired_count = 0`);

      const lifecycleBlock = extractBlock(serviceBlock, /\blifecycle\s*\{/);
      const ignoreMatch = lifecycleBlock.match(/ignore_changes\s*=\s*\[([^\]]+)\]/);
      assert.ok(ignoreMatch, `${serviceName} must define lifecycle.ignore_changes`);
      const ignored = ignoreMatch[1]
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .sort();
      assert.deepEqual(ignored, ["desired_count", "task_definition"]);

      assert.match(serviceBlock, /\bdeployment_minimum_healthy_percent\s*=\s*100\b/);
      assert.match(serviceBlock, /\bdeployment_maximum_percent\s*=\s*200\b/);

      const breakerBlock = extractBlock(serviceBlock, /\bdeployment_circuit_breaker\s*\{/);
      assert.match(breakerBlock, /\benable\s*=\s*true\b/);
      assert.match(breakerBlock, /\brollback\s*=\s*true\b/);
    }

    for (const taskName of ["app", "worker"]) {
      const taskBlock = extractBlock(
        ecsTf,
        new RegExp(`resource\\s+"aws_ecs_task_definition"\\s+"${taskName}"\\s*\\{`),
      );
      assert.match(taskBlock, /\bcpu\s*=\s*"256"/);
      assert.match(taskBlock, /\bmemory\s*=\s*"512"/);
    }

    assert.match(ecsTf, /:bootstrap"/);
    assert.doesNotMatch(ecsTf, /\benvironment\s*=/);
    assert.doesNotMatch(ecsTf, /\bsecrets\s*=/);
    assert.doesNotMatch(ecsTf, /\blogConfiguration\s*=/);
  });

  it("registers the Worker auto scaling target with minimum 0 and never changes the minimum", () => {
    const autoscalingTf = readFileSync(resolve(DEV_DIR, "dev-worker-autoscaling.tf"), "utf-8");
    const target = extractBlock(autoscalingTf, /resource\s+"aws_appautoscaling_target"\s+"dev_worker"\s*\{/);
    // A higher minimum would start Worker tasks before the first deploy; the deploy sets it.
    assert.match(target, /\bmin_capacity\s*=\s*0\s*$/m);
    const lifecycleBlock = extractBlock(target, /\blifecycle\s*\{/);
    assert.match(lifecycleBlock, /ignore_changes\s*=\s*\[\s*min_capacity\s*\]/);
  });

  it("waits 30 seconds for in-flight API requests when a target leaves the load balancer", () => {
    const albTf = readFileSync(resolve(DEV_DIR, "alb.tf"), "utf-8");
    const targetGroup = extractBlock(albTf, /resource\s+"aws_lb_target_group"\s+"api"\s*\{/);
    assert.match(targetGroup, /^\s*deregistration_delay\s*=\s*30\s*$/m);
  });

  it("gives the API and the Worker their own task role, with queue polling and the classifier only on the Worker", () => {
    const apiDefinition = extractBlock(ecsTf, /resource\s+"aws_ecs_task_definition"\s+"app"\s*\{/);
    const workerDefinition = extractBlock(ecsTf, /resource\s+"aws_ecs_task_definition"\s+"worker"\s*\{/);
    assert.match(apiDefinition, /task_role_arn\s*=\s*aws_iam_role\.api_task\.arn/);
    assert.match(workerDefinition, /task_role_arn\s*=\s*aws_iam_role\.worker_task\.arn/);

    const sharedStart = ecsTf.search(/backend_task_shared_statements\s*=\s*\[/);
    const sharedEnd = ecsTf.search(/resource\s+"aws_iam_role"\s+"api_task"/);
    assert.ok(sharedStart !== -1 && sharedEnd > sharedStart, "shared statements must precede the API task role");
    const shared = ecsTf.slice(sharedStart, sharedEnd);
    const apiPolicy = extractBlock(ecsTf, /resource\s+"aws_iam_role_policy"\s+"api_task"\s*\{/);
    const workerPolicy = extractBlock(ecsTf, /resource\s+"aws_iam_role_policy"\s+"worker_task"\s*\{/);

    assert.match(shared, /"sqs:SendMessage"/);
    for (const workerOnly of ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sagemaker:InvokeEndpoint"]) {
      assert.ok(!shared.includes(workerOnly), `shared statements must not grant ${workerOnly}`);
      assert.ok(!apiPolicy.includes(workerOnly), `API task policy must not grant ${workerOnly}`);
      assert.ok(workerPolicy.includes(workerOnly), `Worker task policy must grant ${workerOnly}`);
    }
    assert.match(apiPolicy, /Statement\s*=\s*local\.backend_task_shared_statements\s*$/m);
    assert.match(workerPolicy, /concat\(local\.backend_task_shared_statements,/);
    assert.ok(!/aws_iam_role\.app_task/.test(ecsTf));
  });

  it("leaves no app environment variables, prompts, or removed variables in terraform/dev", () => {
    const devFiles = readdirSync(DEV_DIR).filter(
      (name) => name.endsWith(".tf") || name.endsWith(".tfvars.example"),
    );
    const combined = devFiles
      .map((name) => readFileSync(resolve(DEV_DIR, name), "utf-8"))
      .join("\n");

    const forbidden = [
      ...envMap.environment.map((entry) => entry.name),
      ...envMap.secrets.map((entry) => entry.name),
      "SAGEMAKER_CLASSIFIER_SYSTEM_PROMPT",
      "SAGEMAKER_CLASSIFIER_USER_PROMPT_TEMPLATE",
      "sagemaker_classifier_system_prompt",
      "sagemaker_classifier_user_prompt_template",
      "app_image_tag",
      "api_cpu",
      "api_memory",
      "backend_service_desired_counts",
      "dev_worker_work_items_concurrency",
    ];

    for (const token of forbidden) {
      assert.ok(!combined.includes(token), `terraform/dev must not contain ${token}`);
    }
  });
});
