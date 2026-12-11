import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";

import { publish } from "../../scripts/frontend-deploy/publish.ts";
import { prune, successfulShas } from "../../scripts/frontend-deploy/prune.ts";
import {
  buildFiles,
  CONFIG,
  fakeDeployments,
  FakeS3,
  SHA_A,
  SHA_B,
  SHA_C,
  site,
  storeBuild,
  TARGETS,
} from "./fakes.ts";

const REPOSITORY = "haeinChoe/guardbench-iac";

async function threeVersions(t: TestContext) {
  const s3 = new FakeS3();
  for (const [sha, label] of [[SHA_A, "one"], [SHA_B, "two"], [SHA_C, "three"]]) {
    await storeBuild(t, s3, sha, buildFiles(label));
    await publish(site(s3), sha, CONFIG, () => {});
  }
  s3.events.length = 0;
  return s3;
}

describe("prune", () => {
  it("deletes only assets that no retained version lists, keeping shared ones", async (t) => {
    const s3 = await threeVersions(t);
    const result = await prune(s3.client, TARGETS, [SHA_C, SHA_B]);
    assert.deepEqual(result, { deleted: ["assets/index-one.css", "assets/index-one.js"], skipped: null });
    assert.deepEqual(s3.keys("serving"), [
      "assets/index-three.css",
      "assets/index-three.js",
      "assets/index-two.css",
      "assets/index-two.js",
      "assets/vendor-shared.js",
      "config.json",
      "favicon.svg",
      "index.html",
      "version.json",
    ]);
  });

  it("never deletes anything outside assets/", async (t) => {
    const s3 = await threeVersions(t);
    s3.objects.set("serving/unlisted.txt", { body: Buffer.from("x") });
    await prune(s3.client, TARGETS, [SHA_C]);
    assert.ok(s3.events.length > 0);
    assert.ok(s3.events.every((event) => event.startsWith("delete serving/assets/")), s3.events.join("\n"));
    assert.ok(s3.keys("artifacts").includes(`frontend/${SHA_A}/dist/assets/index-one.js`));
  });

  it("goes through every page of the listing", async (t) => {
    const s3 = await threeVersions(t);
    s3.pageSize = 2;
    const result = await prune(s3.client, TARGETS, [SHA_C]);
    assert.equal(result.deleted.length, 4);
  });

  it("deletes nothing when a retained build is not stored", async (t) => {
    const s3 = await threeVersions(t);
    s3.objects.delete(`artifacts/frontend/${SHA_B}/build.json`);
    const result = await prune(s3.client, TARGETS, [SHA_C, SHA_B]);
    assert.deepEqual(result.deleted, []);
    assert.match(result.skipped as string, new RegExp(SHA_B));
    assert.deepEqual(s3.events, []);
  });
});

describe("successfulShas", () => {
  const sha = (n: number) => n.toString(16).padStart(40, "0");

  it("takes the newest distinct commits that ever succeeded", async () => {
    const github = fakeDeployments([
      { sha: sha(9), states: ["failure", "in_progress"] },
      { sha: sha(8), states: ["success", "in_progress"] },
      // A later deploy turned this success inactive.
      { sha: sha(7), states: ["inactive", "success", "in_progress"] },
      { sha: sha(8), states: ["inactive", "success"] },
      { sha: sha(6), states: ["in_progress"] },
      { sha: sha(5), states: ["success"] },
      { sha: sha(4), states: ["success"] },
    ]);
    assert.deepEqual(await successfulShas(github, REPOSITORY, 3), [sha(8), sha(7), sha(5)]);
    assert.equal(
      github.paths[0],
      `/repos/${REPOSITORY}/deployments?environment=dev&task=deploy%3Afrontend&per_page=100&page=1`,
    );
  });

  it("reads further pages until it has enough", async () => {
    const failures = Array.from({ length: 100 }, (_, n) => ({ sha: sha(n + 10), states: ["failure"] }));
    const github = fakeDeployments([...failures, { sha: sha(1), states: ["success"] }]);
    assert.deepEqual(await successfulShas(github, REPOSITORY, 5), [sha(1)]);
  });
});
