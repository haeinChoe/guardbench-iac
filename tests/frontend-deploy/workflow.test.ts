// Contract of the Frontend deploy workflow: the triggers and permissions, and which steps run
// when an earlier one fails. The steps run through the same condition evaluator as the
// performance workflow, so the conditions tested are the ones written in the file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

import { runWorkflow } from "../performance/workflow.ts";
import type { Action, Workflow, WorkflowStep } from "../performance/workflow.ts";

const text = readFileSync(resolve(import.meta.dirname, "../../.github/workflows/deploy-frontend.yml"), "utf-8");
const workflow = parse(text);
const job = workflow.jobs.deploy;
const steps: WorkflowStep[] = job.steps;

const GUARD = "Require the dev branch";
const SETUP = [
  GUARD,
  "Check out this repository",
  "Set up Node.js",
  "Install script dependencies",
  "Check out the Frontend commit",
  "Set up the Node.js version the Frontend pins",
  "Remember where the Frontend Node.js is",
  "Switch back to the script Node.js",
  "Configure AWS credentials",
];
const VERIFY = "Verify the Frontend commit";
const RECORD = "Create the deployment record";
const TARGETS = "Read the deploy targets";
const BUILD = "Build or reuse the stored build";
const PUBLISH = "Publish";
const SMOKE = "Smoke check";
const RESTORE = "Restore the previous version";
const PRUNE = "Delete assets no retained version uses";
const RESULT = "Record the deployment result";
const SUMMARY = "Show the summary";
const SIMULATED = [VERIFY, RECORD, TARGETS, BUILD, PUBLISH, SMOKE, RESTORE, PRUNE, RESULT, SUMMARY];

/** Run the workflow with the given steps failing; return the names of the steps that ran. */
async function ran(...failing: string[]): Promise<string[]> {
  const actions: Record<string, Action> = Object.fromEntries(
    SIMULATED.map((name) => [name, async () => ({ ok: !failing.includes(name) })]),
  );
  // The evaluator reads the steps of a job named `experiment`.
  const adapted = { jobs: { experiment: job } } as Workflow;
  const report = await runWorkflow(adapted, actions, new Set(SETUP));
  return report.steps.filter((step) => step.ran).map((step) => step.name);
}

describe("deploy-frontend workflow", () => {
  it("is triggered only by workflow_dispatch with a sha", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ["sha"]);
    assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, true);
    assert.equal(job.env.FRONTEND_SHA, "${{ inputs.sha }}");
  });

  it("refuses every ref but dev before any other step", () => {
    const guard = steps[0];
    assert.equal(guard.name, GUARD);
    assert.equal(guard.if, undefined);
    assert.equal(guard["continue-on-error"], undefined);
    const exitCode = (ref: string) =>
      spawnSync("bash", ["-eo", "pipefail", "-c", guard.run ?? ""], { env: { ...process.env, GITHUB_REF: ref } }).status;
    assert.equal(exitCode("refs/heads/dev"), 0);
    for (const ref of ["refs/heads/main", "refs/heads/agent/25-frontend-deploy-workflow", "refs/tags/dev"]) {
      assert.equal(exitCode(ref), 1, ref);
    }
  });

  it("runs one deploy at a time in the dev environment", () => {
    assert.deepEqual(workflow.concurrency, { group: "deploy-frontend-dev", "cancel-in-progress": false });
    assert.equal(job.environment, "dev");
    assert.deepEqual(job.permissions, { "id-token": "write", contents: "read", deployments: "write" });
  });

  it("takes the role and region from the environment and names no AWS resource", () => {
    const credentials = steps.find((step) => step.name === "Configure AWS credentials");
    assert.equal(credentials?.with?.["role-to-assume"], "${{ vars.FRONTEND_DEPLOY_ROLE_ARN }}");
    assert.equal(credentials?.with?.["aws-region"], "${{ vars.AWS_REGION }}");
    assert.doesNotMatch(text, /arn:aws|s3:\/\/|distribution-id [A-Z0-9]|\.cloudfront\.net|ap-northeast-2/);
  });

  it("never expands an input inside a script", () => {
    for (const step of steps) {
      assert.doesNotMatch(step.run ?? "", /\$\{\{/, step.name);
    }
  });

  it("verifies the commit before it asks for AWS credentials", () => {
    const names = steps.map((step) => step.name);
    assert.ok(names.indexOf(VERIFY) < names.indexOf("Check out the Frontend commit"));
    assert.ok(names.indexOf(VERIFY) < names.indexOf("Configure AWS credentials"));
  });

  it("publishes, checks and cleans up without restoring when all is well", async () => {
    assert.deepEqual(await ran(), [VERIFY, RECORD, TARGETS, BUILD, PUBLISH, SMOKE, PRUNE, RESULT, SUMMARY]);
  });

  it("restores when the smoke check fails, and does not clean up", async () => {
    assert.deepEqual(await ran(SMOKE), [VERIFY, RECORD, TARGETS, BUILD, PUBLISH, SMOKE, RESTORE, RESULT, SUMMARY]);
  });

  it("restores when publish fails", async () => {
    assert.deepEqual(await ran(PUBLISH), [VERIFY, RECORD, TARGETS, BUILD, PUBLISH, RESTORE, RESULT, SUMMARY]);
  });

  it("does not touch the site when the build fails", async () => {
    assert.deepEqual(await ran(BUILD), [VERIFY, RECORD, TARGETS, BUILD, RESULT, SUMMARY]);
  });

  it("stops at a commit that fails verification", async () => {
    assert.deepEqual(await ran(VERIFY), [VERIFY, SUMMARY]);
  });

  it("does not restore when only the cleanup fails", async () => {
    assert.ok(!(await ran(PRUNE)).includes(RESTORE));
  });

  it("records success exactly when the smoke check passed", () => {
    const result = steps.find((step) => step.name === RESULT);
    assert.equal(result?.env?.DEPLOYMENT_STATE, "${{ steps.smoke.outcome == 'success' && 'success' || 'failure' }}");
  });
});
