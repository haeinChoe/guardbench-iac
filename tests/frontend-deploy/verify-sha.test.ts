import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { GitHubApi } from "../../scripts/frontend-deploy/common.ts";
import { verifySha } from "../../scripts/frontend-deploy/verify-sha.ts";
import { SHA_A } from "./fakes.ts";

function comparing(status: string): GitHubApi & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    async request(_method, path) {
      paths.push(path);
      return { status };
    },
  };
}

describe("verify-sha", () => {
  for (const status of ["identical", "behind"]) {
    it(`accepts a commit that is ${status} relative to dev`, async () => {
      const github = comparing(status);
      await verifySha(github, SHA_A);
      assert.deepEqual(github.paths, [`/repos/haeinChoe/guardbench-frontend/compare/dev...${SHA_A}?per_page=1`]);
    });
  }

  for (const status of ["ahead", "diverged"]) {
    it(`refuses a commit that is ${status}`, async () => {
      await assert.rejects(verifySha(comparing(status), SHA_A), /not in the history/);
    });
  }

  for (const sha of ["", "abc1234", "A".repeat(40), "g".repeat(40), `${SHA_A}\n`, "dev"]) {
    it(`refuses ${JSON.stringify(sha)} without asking GitHub`, async () => {
      const github = comparing("identical");
      await assert.rejects(verifySha(github, sha), /40 lowercase hexadecimal/);
      assert.deepEqual(github.paths, []);
    });
  }

  it("fails when GitHub does not know the commit", async () => {
    const github: GitHubApi = {
      async request() {
        throw new Error("GitHub GET returned 404");
      },
    };
    await assert.rejects(verifySha(github, SHA_A), /404/);
  });
});
