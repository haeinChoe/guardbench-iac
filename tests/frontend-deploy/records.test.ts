// Deploy targets from SSM, the GitHub Deployment record and the Step Summary.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SSMClient } from "@aws-sdk/client-ssm";

import type { GitHubApi } from "../../scripts/frontend-deploy/common.ts";
import { createDeployment } from "../../scripts/deploy/deployment.ts";
import { renderSummary } from "../../scripts/frontend-deploy/summary.ts";
import { readTargets } from "../../scripts/frontend-deploy/targets.ts";
import { SHA_A, TARGETS } from "./fakes.ts";

function parameters(values: Record<string, string>): SSMClient {
  return {
    async send(command: any) {
      const value = values[command.input.Name];
      if (value === undefined) {
        throw Object.assign(new Error(command.input.Name), { name: "ParameterNotFound" });
      }
      return { Parameter: { Value: value } };
    },
  } as unknown as SSMClient;
}

describe("deploy targets", () => {
  const values = {
    "/guardbench/dev/frontend/serving-bucket": TARGETS.servingBucket,
    "/guardbench/dev/frontend/artifact-bucket": TARGETS.artifactBucket,
    "/guardbench/dev/frontend/distribution-id": TARGETS.distributionId,
    "/guardbench/dev/frontend/url": TARGETS.url,
  };

  it("reads the four parameters under the prefix", async () => {
    assert.deepEqual(await readTargets(parameters(values), "/guardbench/dev/frontend"), TARGETS);
  });

  it("fails when a parameter is missing", async () => {
    const { "/guardbench/dev/frontend/url": _, ...rest } = values;
    await assert.rejects(readTargets(parameters(rest), "/guardbench/dev/frontend"), /url/);
  });
});

describe("deployment record", () => {
  for (const [component, label] of [["frontend", "Frontend"], ["backend", "Backend"]] as const) {
    it(`records the ${label} commit in the payload and marks the deployment in progress`, async () => {
      const calls: [string, unknown][] = [];
      const github: GitHubApi = {
        async request(_method, path, body) {
          calls.push([path, body]);
          return { id: 7 };
        },
      };
      const id = await createDeployment(github, "o/r", { component, ref: "iac-commit", sha: SHA_A });
      assert.equal(id, 7);
      assert.deepEqual(calls, [
        [
          "/repos/o/r/deployments",
          {
            ref: "iac-commit",
            task: `deploy:${component}`,
            environment: "dev",
            auto_merge: false,
            required_contexts: [],
            payload: { sha: SHA_A },
            description: `${label} ${SHA_A}`,
          },
        ],
        ["/repos/o/r/deployments/7/statuses", { state: "in_progress" }],
      ]);
    });
  }
});

describe("summary", () => {
  it("shows sha, build hash, reuse, smoke result and restore", () => {
    const text = renderSummary(
      SHA_A,
      { buildHash: "hash", reused: true },
      { status: "FAIL", checks: [{ name: "version", status: "FAIL", message: "a|b" }] },
      { restored: true, message: "restored previous" },
    );
    for (const part of [SHA_A, "`hash`", "reused: yes", "smoke check: FAIL", "restored (restored previous)", "a\\|b"]) {
      assert.ok(text.includes(part), `${part} is missing from\n${text}`);
    }
  });

  it("renders when the run stopped before the build", () => {
    assert.match(renderSummary(SHA_A, null, null, null), /smoke check: not run/);
  });
});
