// Contract of the Backend image build workflow: triggers, ref guard, permissions, step ordering,
// conditional execution through the shared workflow evaluator, and alignment with the OIDC trust
// policy path in terraform/shared.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

import { runWorkflow } from "../performance/workflow.ts";
import type { Action, ActionResult, Workflow, WorkflowStep } from "../performance/workflow.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_REL_PATH = ".github/workflows/build-backend-image.yml";
const WORKFLOW_ABS_PATH = resolve(REPO_ROOT, WORKFLOW_REL_PATH);
const text = readFileSync(WORKFLOW_ABS_PATH, "utf-8");
const workflow = parse(text);
const job = workflow.jobs.build;
const steps: WorkflowStep[] = job.steps;

const GUARD = "Require the dev branch";
const SETUP = [
  GUARD,
  "Check out this repository",
  "Set up Node.js",
  "Install script dependencies",
];
const VERIFY = "Verify the Backend commit";
const AWS = "Configure AWS credentials";
const CHECK = "Check whether the image exists";
const ECR_LOGIN = "Log in to Amazon ECR";
const BACKEND_CHECKOUT = "Check out the Backend commit";
const SETUP_JAVA = "Set up Java 21";
const BUILD = "Build the Backend image";
const PUSH = "Push the Backend image";
const SUMMARY = "Show the summary";

const BUILD_STEPS = [ECR_LOGIN, BACKEND_CHECKOUT, SETUP_JAVA, BUILD, PUSH];
const SIMULATED = [VERIFY, AWS, CHECK, ...BUILD_STEPS, SUMMARY];

async function ran(
  overrides: Partial<Record<string, () => Promise<ActionResult>>> = {},
): Promise<string[]> {
  const actions: Record<string, Action> = Object.fromEntries(
    SIMULATED.map((name) => [
      name,
      overrides[name] ?? (async () => ({ ok: true })),
    ]),
  );
  // The evaluator reads the steps of a job named `experiment`.
  const adapted = { jobs: { experiment: job } } as Workflow;
  const report = await runWorkflow(adapted, actions, new Set(SETUP));
  return report.steps.filter((step) => step.ran).map((step) => step.name);
}

describe("build-backend-image workflow", () => {
  it("supports workflow_dispatch and workflow_call with sha input and image/digest outputs", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch", "workflow_call"]);
    for (const trigger of ["workflow_dispatch", "workflow_call"]) {
      assert.deepEqual(Object.keys(workflow.on[trigger].inputs), ["sha"]);
      assert.equal(workflow.on[trigger].inputs.sha.required, true);
      assert.equal(workflow.on[trigger].inputs.sha.type, "string");
    }
    assert.deepEqual(Object.keys(workflow.on.workflow_call.outputs), ["image", "digest"]);
    assert.equal(workflow.on.workflow_call.outputs.image.value, "${{ jobs.build.outputs.image }}");
    assert.equal(workflow.on.workflow_call.outputs.digest.value, "${{ jobs.build.outputs.digest }}");
    assert.equal(job.outputs.image, "${{ steps.check.outputs.image }}");
    assert.equal(job.outputs.digest, "${{ steps.check.outputs.digest || steps.push.outputs.digest }}");
    assert.equal(job.env.BACKEND_SHA, "${{ inputs.sha }}");
    assert.equal(job.env.ECR_REPOSITORY, "guardbench-dev");
  });

  it("refuses every ref but dev before any other step", () => {
    const guard = steps[0];
    assert.equal(guard.name, GUARD);
    assert.equal(guard.if, undefined);
    assert.equal(guard["continue-on-error"], undefined);
    const exitCode = (ref: string) =>
      spawnSync("bash", ["-eo", "pipefail", "-c", guard.run ?? ""], {
        env: { ...process.env, GITHUB_REF: ref },
      }).status;
    assert.equal(exitCode("refs/heads/dev"), 0);
    for (const ref of ["refs/heads/main", "refs/heads/agent/52-backend-image-build", "refs/tags/dev"]) {
      assert.equal(exitCode(ref), 1, ref);
    }
  });

  it("runs in the dev environment with minimal permissions and per-sha concurrency", () => {
    assert.equal(workflow.concurrency, undefined);
    assert.equal(job.environment, "dev");
    assert.deepEqual(job.permissions, { "id-token": "write", contents: "read" });
    assert.deepEqual(job.concurrency, {
      group: "build-backend-image-${{ inputs.sha }}",
      "cancel-in-progress": false,
    });
  });

  it("takes role and region from environment variables, pins every action by SHA, and logs in via aws cli", () => {
    const credentials = steps.find((step) => step.name === AWS);
    assert.equal(credentials?.with?.["role-to-assume"], "${{ vars.BACKEND_IMAGE_ROLE_ARN }}");
    assert.equal(credentials?.with?.["aws-region"], "${{ vars.AWS_REGION }}");
    assert.doesNotMatch(text, /arn:aws|ap-northeast-2|amazon-ecr-login/);

    for (const step of steps) {
      if (step.uses) {
        assert.match(step.uses, /@[0-9a-f]{40}$/, step.name);
      }
      assert.doesNotMatch(step.run ?? "", /\$\{\{/, step.name);
    }

    const login = steps.find((step) => step.name === ECR_LOGIN);
    assert.match(login?.run ?? "", /aws ecr get-login-password.*\|\s*docker login.*--password-stdin/);

    const checkout = steps.find((step) => step.name === BACKEND_CHECKOUT);
    assert.equal(checkout?.with?.repository, "haeinChoe/guardbench-backend");
    assert.equal(checkout?.with?.ref, "${{ env.BACKEND_SHA }}");
    assert.equal(checkout?.with?.["persist-credentials"], false);
  });

  it("verifies the commit history before requesting AWS credentials or checking out Backend", () => {
    const names = steps.map((step) => step.name);
    assert.ok(names.indexOf(VERIFY) < names.indexOf(AWS));
    assert.ok(names.indexOf(VERIFY) < names.indexOf(BACKEND_CHECKOUT));
    assert.ok(names.indexOf(AWS) < names.indexOf(CHECK));
  });

  it("skips all build and push steps when the image already exists in ECR", async () => {
    const executed = await ran({
      [CHECK]: async () => ({ ok: true, outputs: { exists: "true" } }),
    });
    assert.deepEqual(executed, [VERIFY, AWS, CHECK, SUMMARY]);
    for (const step of BUILD_STEPS) {
      assert.ok(!executed.includes(step), `expected ${step} to be skipped`);
    }
  });

  it("runs login, checkout, java setup, build, and push when the image is missing", async () => {
    const executed = await ran({
      [CHECK]: async () => ({ ok: true, outputs: { exists: "false" } }),
    });
    assert.deepEqual(executed, [VERIFY, AWS, CHECK, ...BUILD_STEPS, SUMMARY]);
  });

  it("stops before AWS authentication when SHA verification fails", async () => {
    const executed = await ran({
      [VERIFY]: async () => ({ ok: false }),
    });
    assert.deepEqual(executed, [VERIFY, SUMMARY]);
  });

  it("skips push when the image build fails", async () => {
    const executed = await ran({
      [CHECK]: async () => ({ ok: true, outputs: { exists: "false" } }),
      [BUILD]: async () => ({ ok: false }),
    });
    assert.deepEqual(executed, [VERIFY, AWS, CHECK, ECR_LOGIN, BACKEND_CHECKOUT, SETUP_JAVA, BUILD, SUMMARY]);
  });

  it("matches the workflow path in the Terraform OIDC trust policy", () => {
    const variablesTf = readFileSync(resolve(REPO_ROOT, "terraform/shared/variables.tf"), "utf-8");
    const match = /variable\s+"backend_image_workflow_path"\s*\{[\s\S]*?\bdefault\s*=\s*"([^"]+)"/.exec(variablesTf);
    assert.ok(match, "backend_image_workflow_path default not found");
    assert.equal(match[1], WORKFLOW_REL_PATH);
    assert.ok(existsSync(resolve(REPO_ROOT, match[1])), `workflow file missing at ${match[1]}`);
  });
});
