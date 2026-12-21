// Contract of the Backend deploy workflow: triggers, concurrency, permissions, how the two jobs
// connect, and which steps run when an earlier one fails or the run is cancelled. The steps run
// through the same condition evaluator as the other workflows, so the conditions tested are the
// ones written in the file.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { parse } from "yaml";

import { DEPLOY_TIMEOUT_SECONDS, RESTORE_TIMEOUT_SECONDS } from "../../scripts/backend-deploy/deploy.ts";
import { evaluateIf, runWorkflow, RunState } from "../performance/workflow.ts";
import type { Action, Outcome, Workflow, WorkflowStep } from "../performance/workflow.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_PATH = ".github/workflows/deploy-backend.yml";
const text = readFileSync(resolve(REPO_ROOT, WORKFLOW_PATH), "utf-8");
const workflow = parse(text);
const job = workflow.jobs.deploy;
const steps: WorkflowStep[] = job.steps;
const step = (name: string) => steps.find((candidate) => candidate.name === name);

const GUARD = "Require the dev branch";
const NOT_SIMULATED = new Set([GUARD, "Check out this repository", "Set up Node.js", "Configure AWS credentials"]);
const INSTALL = "Install script dependencies";
const RECORD = "Create the deployment record";
const ASSEMBLE = "Assemble the task definitions";
const CHECK = "Check that the commit may be deployed";
const DEPLOY = "Deploy the Worker and the API";
const RESTORE = "Restore the previous version";
const RESULT = "Record the deployment result";
const SUMMARY = "Show the summary";
const SIMULATED = [INSTALL, RECORD, ASSEMBLE, CHECK, DEPLOY, RESTORE, RESULT, SUMMARY];

/** Run the workflow with the given steps failing; return the names of the steps that ran. */
async function ran(...failing: string[]): Promise<string[]> {
  const actions: Record<string, Action> = Object.fromEntries(
    SIMULATED.map((name) => [name, async () => ({ ok: !failing.includes(name) })]),
  );
  // The evaluator reads the steps of a job named `experiment`.
  const report = await runWorkflow({ jobs: { experiment: job } } as Workflow, actions, NOT_SIMULATED);
  return report.steps.filter((item) => item.ran).map((item) => item.name);
}

/** The steps that run after `deploy` ended with this outcome, with the other steps succeeded. */
function ranAfterDeploy(deploy: Outcome, cancelled: boolean): string[] {
  const state = new RunState();
  state.cancelled = cancelled;
  state.failed = deploy === "failure";
  state.outcomes.set("install", "success");
  state.outcomes.set("deployment", "success");
  state.outcomes.set("deploy", deploy);
  return [RESTORE, RESULT, SUMMARY].filter((name) => evaluateIf(step(name)?.if, state));
}

describe("deploy-backend workflow", () => {
  it("is started by workflow_dispatch with a sha, one run at a time, and never cancels a running one", () => {
    assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ["sha"]);
    assert.equal(workflow.on.workflow_dispatch.inputs.sha.required, true);
    assert.deepEqual(workflow.concurrency, { group: "deploy-backend-dev", "cancel-in-progress": false });
    assert.deepEqual(workflow.permissions, { contents: "read" });
  });

  it("builds the image first, then deploys it with the deploy role", () => {
    const image = workflow.jobs.image;
    assert.equal(image.uses, "./.github/workflows/build-backend-image.yml");
    assert.deepEqual(image.with, { sha: "${{ inputs.sha }}" });
    assert.deepEqual(image.permissions, { "id-token": "write", contents: "read" });
    const called = parse(readFileSync(resolve(REPO_ROOT, image.uses), "utf-8"));
    assert.ok("image" in called.on.workflow_call.outputs);

    assert.equal(job.needs, "image");
    assert.equal(job.environment, "dev");
    assert.equal(job["timeout-minutes"], 65);
    assert.deepEqual(job.permissions, { "id-token": "write", contents: "read", deployments: "write" });
    assert.equal(job.env.BACKEND_SHA, "${{ inputs.sha }}");
    assert.equal(job.env.PARAMETER_PREFIX, "/guardbench/dev/backend");
    assert.equal(step("Configure AWS credentials")?.with?.["role-to-assume"], "${{ vars.BACKEND_DEPLOY_ROLE_ARN }}");
    assert.equal(step(CHECK)?.env?.IMAGE, "${{ needs.image.outputs.image }}");
  });

  it("refuses every ref but dev before any other step", () => {
    assert.equal(steps[0].name, GUARD);
    const exitCode = (ref: string) =>
      spawnSync("bash", ["-eo", "pipefail", "-c", steps[0].run ?? ""], { env: { ...process.env, GITHUB_REF: ref } }).status;
    assert.equal(exitCode("refs/heads/dev"), 0);
    assert.equal(exitCode("refs/heads/main"), 1);
  });

  it("passes inputs to scripts only through env and pins every action", () => {
    for (const item of steps) {
      assert.doesNotMatch(item.run ?? "", /\$\{\{/, item.name);
      if (item.uses) {
        assert.match(item.uses, /@[0-9a-f]{40}$/, item.name);
      }
    }
  });

  it("deploys, then records and summarizes, when all is well", async () => {
    assert.deepEqual(await ran(), [INSTALL, RECORD, ASSEMBLE, CHECK, DEPLOY, RESULT, SUMMARY]);
  });

  it("registers and changes nothing when the assembly or the check fails", async () => {
    assert.deepEqual(await ran(ASSEMBLE), [INSTALL, RECORD, ASSEMBLE, RESULT, SUMMARY]);
    assert.deepEqual(await ran(CHECK), [INSTALL, RECORD, ASSEMBLE, CHECK, RESULT, SUMMARY]);
  });

  it("restores when the deploy fails, and still records and summarizes when the restore fails", async () => {
    assert.deepEqual(await ran(DEPLOY), [INSTALL, RECORD, ASSEMBLE, CHECK, DEPLOY, RESTORE, RESULT, SUMMARY]);
    assert.deepEqual(await ran(DEPLOY, RESTORE), [INSTALL, RECORD, ASSEMBLE, CHECK, DEPLOY, RESTORE, RESULT, SUMMARY]);
  });

  it("restores a cancelled deploy but not a run cancelled before the deploy started", () => {
    assert.deepEqual(ranAfterDeploy("cancelled", true), [RESTORE, RESULT, SUMMARY]);
    assert.deepEqual(ranAfterDeploy("skipped", true), [RESULT, SUMMARY]);
  });

  it("records success exactly when the deploy succeeded, even if it was restored", () => {
    assert.equal(step(RESULT)?.env?.DEPLOYMENT_STATE, "${{ steps.deploy.outcome == 'success' && 'success' || 'failure' }}");
  });

  it("gives deploy and restore enough time for two services each", () => {
    assert.equal(step(DEPLOY)?.["timeout-minutes"], 32);
    assert.equal(step(RESTORE)?.["timeout-minutes"], 22);
    assert.ok(32 * 60 >= 2 * DEPLOY_TIMEOUT_SECONDS);
    assert.ok(22 * 60 >= 2 * RESTORE_TIMEOUT_SECONDS);
  });

  it("matches the workflow path the Terraform deploy role trusts", () => {
    const variables = readFileSync(resolve(REPO_ROOT, "terraform/dev/variables.tf"), "utf-8");
    const match = /variable\s+"backend_deploy_workflow_path"\s*\{[\s\S]*?\bdefault\s*=\s*"([^"]+)"/.exec(variables);
    assert.equal(match?.[1], WORKFLOW_PATH);
    assert.ok(existsSync(resolve(REPO_ROOT, WORKFLOW_PATH)));
  });
});
