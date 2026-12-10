import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";

import { IMMUTABLE, NO_CACHE } from "../../scripts/frontend-deploy/common.ts";
import type { Deps } from "../../scripts/frontend-deploy/common.ts";
import type { FrontendConfig } from "../../scripts/frontend-deploy/config.ts";
import { publish } from "../../scripts/frontend-deploy/publish.ts";
import type { PublishState } from "../../scripts/frontend-deploy/publish.ts";
import { main as restoreMain, restore } from "../../scripts/frontend-deploy/restore.ts";
import {
  buildFiles,
  CONFIG,
  FakeCloudFront,
  FakeS3,
  SHA_A,
  SHA_B,
  site,
  storeBuild,
  temporaryDirectory,
} from "./fakes.ts";

const ENTRY_PATHS = ["/index.html", "/config.json", "/version.json"];
const DEMO: FrontendConfig = { dataMode: "demo", allowedModes: ["demo"], apiBaseUrl: "", environment: "dev" };

/** SHA_A is live with the demo config, SHA_B is stored and about to be published. */
async function deployed(t: TestContext) {
  const s3 = new FakeS3();
  const cloudfront = new FakeCloudFront(s3.events);
  const first = await storeBuild(t, s3, SHA_A, buildFiles("one"));
  const second = await storeBuild(t, s3, SHA_B, buildFiles("two"));
  await publish(site(s3, cloudfront), SHA_A, DEMO, () => {});
  s3.events.length = 0;
  cloudfront.paths.length = 0;
  return { s3, cloudfront, first, second };
}

function servedSha(s3: FakeS3): string {
  return JSON.parse(s3.text("serving", "version.json")).sha;
}

describe("publish", () => {
  it("uploads the assets first, then the entry files, then invalidates exactly those", async (t) => {
    const { s3, cloudfront, second } = await deployed(t);
    cloudfront.pending = 3;
    await publish(site(s3, cloudfront), SHA_B, CONFIG, () => {});
    assert.deepEqual(s3.events, [
      "put serving/assets/index-two.css",
      "put serving/assets/index-two.js",
      "put serving/assets/vendor-shared.js",
      "put serving/favicon.svg",
      "put serving/index.html",
      "put serving/config.json",
      "put serving/version.json",
      "invalidate",
    ]);
    assert.deepEqual(cloudfront.paths, [ENTRY_PATHS]);
    assert.equal(cloudfront.polls, 3, "waits until the invalidation completes");
    assert.deepEqual(JSON.parse(s3.text("serving", "version.json")), {
      sha: SHA_B,
      buildHash: second.buildHash,
      deployedAt: "2026-01-02T03:04:05Z",
    });
    assert.deepEqual(JSON.parse(s3.text("serving", "config.json")), CONFIG);
    assert.ok(s3.keys("serving").includes("assets/index-one.js"), "the previous assets stay");
  });

  it("sets content types and cache headers", async (t) => {
    const { s3 } = await deployed(t);
    const header = (key: string) => {
      const object = s3.objects.get(`serving/${key}`);
      return [object?.contentType, object?.cacheControl];
    };
    assert.deepEqual(header("assets/index-one.js"), ["text/javascript; charset=utf-8", IMMUTABLE]);
    assert.deepEqual(header("assets/index-one.css"), ["text/css; charset=utf-8", IMMUTABLE]);
    assert.deepEqual(header("index.html"), ["text/html; charset=utf-8", NO_CACHE]);
    assert.deepEqual(header("config.json"), ["application/json; charset=utf-8", NO_CACHE]);
    assert.deepEqual(header("version.json"), ["application/json; charset=utf-8", NO_CACHE]);
    assert.deepEqual(header("favicon.svg"), ["image/svg+xml", NO_CACHE]);
  });

  it("serves its own config.json, not one that came with the build", async (t) => {
    const s3 = new FakeS3();
    await storeBuild(t, s3, SHA_A, { ...buildFiles("one"), "config.json": '{"dataMode":"demo"}' });
    await publish(site(s3), SHA_A, CONFIG, () => {});
    assert.deepEqual(JSON.parse(s3.text("serving", "config.json")), CONFIG);
    assert.equal(s3.events.filter((event) => event === "put serving/config.json").length, 1);
  });

  it("records the live version before writing anything", async (t) => {
    const { s3, first } = await deployed(t);
    const states: [PublishState, number][] = [];
    await publish(site(s3), SHA_B, CONFIG, (state) => states.push([state, s3.events.length]));
    assert.equal(states.length, 1);
    const [state, writesBefore] = states[0];
    assert.equal(writesBefore, 0);
    assert.equal(state.previous?.sha, SHA_A);
    assert.equal(state.previous?.buildHash, first.buildHash);
    assert.deepEqual(JSON.parse(state.previous?.config as string), DEMO);
  });

  it("has no previous version on the first deploy", async (t) => {
    const s3 = new FakeS3();
    await storeBuild(t, s3, SHA_A, buildFiles("one"));
    let state: PublishState | undefined;
    await publish(site(s3), SHA_A, CONFIG, (value) => (state = value));
    assert.equal(state?.previous, null);
  });

  it("leaves the entry files alone when an asset upload fails", async (t) => {
    const { s3, cloudfront } = await deployed(t);
    s3.fail = (command, bucket, key) =>
      command === "PutObjectCommand" && bucket === "serving" && key === "assets/vendor-shared.js"
        ? new Error("upload failed")
        : undefined;
    await assert.rejects(publish(site(s3, cloudfront), SHA_B, CONFIG, () => {}), /upload failed/);
    assert.equal(servedSha(s3), SHA_A);
    assert.match(s3.text("serving", "index.html"), /index-one\.js/);
    assert.deepEqual(cloudfront.paths, []);
  });

  it("does not switch when an uploaded asset cannot be confirmed", async (t) => {
    const { s3 } = await deployed(t);
    s3.fail = (command, _bucket, key) =>
      command === "HeadObjectCommand" && key === "assets/index-two.js" ? new Error("not there") : undefined;
    await assert.rejects(publish(site(s3), SHA_B, CONFIG, () => {}), /not there/);
    assert.equal(servedSha(s3), SHA_A);
  });

  it("fails without a stored build", async () => {
    const s3 = new FakeS3();
    await assert.rejects(publish(site(s3), SHA_A, CONFIG, () => assert.fail("nothing to record")), /no stored build/);
    assert.deepEqual(s3.events, []);
  });
});

describe("restore", () => {
  it("brings back the previous entry files and config after a publish that broke midway", async (t) => {
    const { s3, cloudfront, first } = await deployed(t);
    s3.fail = (command, bucket, key) =>
      command === "PutObjectCommand" && bucket === "serving" && key === "version.json"
        ? new Error("upload failed")
        : undefined;
    let state: PublishState | undefined;
    await assert.rejects(publish(site(s3, cloudfront), SHA_B, CONFIG, (value) => (state = value)), /upload failed/);
    assert.match(s3.text("serving", "index.html"), /index-two\.js/, "index.html had already been replaced");

    s3.fail = () => undefined;
    const result = await restore(site(s3, cloudfront), state as PublishState, CONFIG);
    assert.equal(result.restored, true);
    assert.equal(result.previousSha, SHA_A);
    assert.match(s3.text("serving", "index.html"), /index-one\.js/);
    assert.deepEqual(JSON.parse(s3.text("serving", "config.json")), DEMO, "the config it was served with");
    assert.equal(servedSha(s3), SHA_A);
    assert.equal(JSON.parse(s3.text("serving", "version.json")).buildHash, first.buildHash);
    assert.deepEqual(cloudfront.paths.at(-1), ENTRY_PATHS);
  });

  it("only reports when there is no previous version", async () => {
    const s3 = new FakeS3();
    const result = await restore(site(s3), { sha: SHA_B, previous: null }, CONFIG);
    assert.equal(result.restored, false);
    assert.deepEqual(s3.events, []);
  });

  it("only reports when the previous build is no longer stored", async () => {
    const s3 = new FakeS3();
    const previous = { sha: SHA_A, buildHash: "x", config: null };
    const result = await restore(site(s3), { sha: SHA_B, previous }, CONFIG);
    assert.equal(result.restored, false);
    assert.match(result.message, /no longer stored/);
    assert.deepEqual(s3.events, []);
  });

  it("does nothing when publish never recorded a state", async (t) => {
    const directory = temporaryDirectory(t);
    const output = join(directory, "restore.json");
    const code = await restoreMain(
      ["--state", join(directory, "none.json"), "--targets", "unused", "--config", "unused", "--output", output],
      {} as Deps,
    );
    assert.equal(code, 0);
    assert.ok(existsSync(output));
    assert.equal(JSON.parse(readFileSync(output, "utf-8")).restored, false);
  });
});
