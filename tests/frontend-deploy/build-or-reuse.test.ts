import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildOrReuse, computeBuildHash } from "../../scripts/frontend-deploy/build-or-reuse.ts";
import { buildFiles, FakeS3, NOW, SHA_A, storeBuild, temporaryDirectory, writeTree } from "./fakes.ts";

describe("build-or-reuse", () => {
  it("builds once, stores dist and writes build.json last", async (t) => {
    const s3 = new FakeS3();
    const manifest = await storeBuild(t, s3, SHA_A, buildFiles("one"));
    assert.deepEqual(manifest, {
      sha: SHA_A,
      buildHash: manifest.buildHash,
      files: ["assets/index-one.css", "assets/index-one.js", "assets/vendor-shared.js", "favicon.svg", "index.html"],
      nodeVersion: "v22.0.0",
      builtAt: "2026-01-02T03:04:05Z",
    });
    assert.deepEqual(s3.events, [
      ...manifest.files.map((file) => `put artifacts/frontend/${SHA_A}/dist/${file}`),
      `put artifacts/frontend/${SHA_A}/build.json`,
    ]);
    assert.deepEqual(JSON.parse(s3.text("artifacts", `frontend/${SHA_A}/build.json`)), manifest);
  });

  it("reuses the stored build without building or writing", async (t) => {
    const s3 = new FakeS3();
    const first = await storeBuild(t, s3, SHA_A, buildFiles("one"));
    const writes = s3.events.length;
    const result = await buildOrReuse(s3.client, "artifacts", SHA_A, async () => assert.fail("must not build"));
    assert.equal(result.reused, true);
    assert.deepEqual(result.manifest, first);
    assert.equal(s3.events.length, writes);
  });

  it("uploads nothing when the build fails", async () => {
    const s3 = new FakeS3();
    await assert.rejects(
      buildOrReuse(s3.client, "artifacts", SHA_A, async () => {
        throw new Error("npm run build failed (1)");
      }),
      /npm run build failed/,
    );
    assert.deepEqual(s3.events, []);
  });

  it("uploads nothing when the output has no index.html", async (t) => {
    const s3 = new FakeS3();
    const dist = temporaryDirectory(t);
    writeTree(dist, { "assets/index.js": "1" });
    await assert.rejects(
      buildOrReuse(s3.client, "artifacts", SHA_A, async () => ({ distDir: dist, nodeVersion: "v22.0.0" }), () => NOW),
      /no index\.html/,
    );
    assert.deepEqual(s3.events, []);
  });

  it("does not take a failed read for a missing build", async () => {
    const s3 = new FakeS3();
    s3.fail = () => Object.assign(new Error("denied"), { name: "AccessDenied" });
    await assert.rejects(
      buildOrReuse(s3.client, "artifacts", SHA_A, async () => assert.fail("must not build")),
      /denied/,
    );
  });

  it("hashes paths and contents, whatever the listing order", () => {
    const file = (text: string) => Buffer.from(text);
    const hash = computeBuildHash(new Map([["a.js", file("1")], ["b.js", file("2")]]));
    assert.equal(computeBuildHash(new Map([["b.js", file("2")], ["a.js", file("1")]])), hash);
    assert.notEqual(computeBuildHash(new Map([["a.js", file("1")], ["b.js", file("3")]])), hash);
    assert.notEqual(computeBuildHash(new Map([["a.js", file("1")], ["c.js", file("2")]])), hash);
  });

  it("gives the same hash for the same output built in another directory", async (t) => {
    const first = await storeBuild(t, new FakeS3(), SHA_A, buildFiles("one"));
    const second = await storeBuild(t, new FakeS3(), SHA_A, buildFiles("one"));
    assert.equal(second.buildHash, first.buildHash);
  });
});
