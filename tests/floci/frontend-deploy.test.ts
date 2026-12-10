// Frontend deploy flow against Floci's S3: build-or-reuse → publish → prune, for three
// commits, with a real `npm ci && npm run build`. CloudFront and the GitHub API are fakes.
//
// Needs Docker. Run explicitly: npm run test:floci:frontend

import { CreateBucketCommand, HeadObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { after, before, describe, it } from "node:test";
import type { TestContext } from "node:test";

import { buildOrReuse, npmBuild } from "../../scripts/frontend-deploy/build-or-reuse.ts";
import { IMMUTABLE, NO_CACHE, readText } from "../../scripts/frontend-deploy/common.ts";
import type { Targets } from "../../scripts/frontend-deploy/common.ts";
import { prune, successfulShas } from "../../scripts/frontend-deploy/prune.ts";
import { publish } from "../../scripts/frontend-deploy/publish.ts";
import type { PublishState, Site } from "../../scripts/frontend-deploy/publish.ts";
import {
  buildFiles,
  CONFIG,
  FakeCloudFront,
  fakeDeployments,
  temporaryDirectory,
  writeTree,
} from "../frontend-deploy/fakes.ts";
import { Floci, REGION } from "./harness.ts";

const skip = process.env.FLOCI_PIPELINE === "1" ? false : "set FLOCI_PIPELINE=1 to run the Floci test (needs Docker)";
const TIMEOUT = 5 * 60 * 1000;
const TARGETS: Targets = {
  servingBucket: "frontend-serving",
  artifactBucket: "frontend-artifacts",
  distributionId: "DIST",
  url: "https://site.example",
};

/** A Frontend checkout without dependencies whose build writes `buildFiles(label)` to dist/. */
function checkout(t: TestContext, label: string): { directory: string; sha: string } {
  const directory = temporaryDirectory(t);
  writeTree(directory, {
    ".node-version": `${process.versions.node.split(".")[0]}\n`,
    "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { build: "node build.cjs" } }),
    "package-lock.json": JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "fixture", version: "1.0.0" } },
    }),
    "files.json": JSON.stringify(buildFiles(label)),
    "build.cjs": `
const fs = require("node:fs");
const path = require("node:path");
for (const [name, content] of Object.entries(require("./files.json"))) {
  fs.mkdirSync(path.dirname("dist/" + name), { recursive: true });
  fs.writeFileSync("dist/" + name, content);
}
`,
  });
  const git = (...args: string[]) => {
    const done = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], {
      cwd: directory,
      encoding: "utf-8",
    });
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "--message", label);
  return { directory, sha: git("rev-parse", "HEAD") };
}

describe("Floci frontend deploy", { skip }, () => {
  const floci = new Floci();
  let s3: S3Client;

  before(
    async () => {
      try {
        await floci.start();
      } catch (error) {
        floci.stop();
        throw error;
      }
      s3 = floci.client(S3Client);
      for (const bucket of [TARGETS.servingBucket, TARGETS.artifactBucket]) {
        await s3.send(
          new CreateBucketCommand({ Bucket: bucket, CreateBucketConfiguration: { LocationConstraint: REGION } }),
        );
      }
    },
    { timeout: TIMEOUT },
  );

  after(() => {
    s3?.destroy();
    floci.stop();
  });

  async function keys(bucket: string, prefix = ""): Promise<string[]> {
    const listing = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
    return (listing.Contents ?? []).map((item) => item.Key as string).sort();
  }

  it("builds once per commit, publishes, and prunes the assets no retained version uses", { timeout: TIMEOUT }, async (t) => {
    const cloudfront = new FakeCloudFront();
    const site: Site = { s3, cloudfront: cloudfront.client, targets: TARGETS, waiting: { pollSeconds: 0 } };
    const commits = ["one", "two", "three"].map((label) => checkout(t, label));
    const states: PublishState[] = [];

    for (const { directory, sha } of commits) {
      const built = await buildOrReuse(s3, TARGETS.artifactBucket, sha, npmBuild(directory, sha, dirname(process.execPath)));
      assert.equal(built.reused, false);
      await publish(site, sha, CONFIG, (state) => states.push(state));
    }
    const [one, two, three] = commits.map((commit) => commit.sha);
    assert.deepEqual(states.map((state) => state.previous?.sha ?? null), [null, one, two]);
    assert.equal(cloudfront.paths.length, 3);

    const again = await buildOrReuse(s3, TARGETS.artifactBucket, one, async () => assert.fail("must reuse"));
    assert.equal(again.reused, true);

    const version = JSON.parse((await readText(s3, TARGETS.servingBucket, "version.json")) as string);
    assert.equal(version.sha, three);
    assert.deepEqual(JSON.parse((await readText(s3, TARGETS.servingBucket, "config.json")) as string), CONFIG);
    for (const [key, cacheControl] of [
      ["index.html", NO_CACHE],
      ["config.json", NO_CACHE],
      ["version.json", NO_CACHE],
      ["assets/index-three.js", IMMUTABLE],
    ]) {
      const head = await s3.send(new HeadObjectCommand({ Bucket: TARGETS.servingBucket, Key: key }));
      assert.equal(head.CacheControl, cacheControl, key);
    }
    assert.equal((await keys(TARGETS.servingBucket, "assets/")).length, 7, "publish deletes nothing");

    const github = fakeDeployments([
      { sha: two, states: ["success"] },
      { sha: one, states: ["inactive", "success"] },
    ]);
    const retained = [three, ...(await successfulShas(github, "owner/repository", 1))];
    const pruned = await prune(s3, TARGETS, retained);
    assert.deepEqual(pruned, { deleted: ["assets/index-one.css", "assets/index-one.js"], skipped: null });
    assert.deepEqual(await keys(TARGETS.servingBucket), [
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
    assert.ok((await keys(TARGETS.artifactBucket)).includes(`frontend/${one}/dist/assets/index-one.js`));
  });
});
