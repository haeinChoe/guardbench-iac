import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";

import { IMMUTABLE } from "../../scripts/frontend-deploy/common.ts";
import { publish } from "../../scripts/frontend-deploy/publish.ts";
import { referencedPaths, smoke, SPA_ROUTE } from "../../scripts/frontend-deploy/smoke.ts";
import type { SmokeResult } from "../../scripts/frontend-deploy/smoke.ts";
import { buildFiles, CONFIG, FakeS3, SHA_A, SHA_B, site, siteFetcher, storeBuild, TARGETS } from "./fakes.ts";

async function published(t: TestContext) {
  const s3 = new FakeS3();
  const manifest = await storeBuild(t, s3, SHA_A, buildFiles("one"));
  await publish(site(s3), SHA_A, CONFIG, () => {});
  return { s3, expected: { sha: SHA_A, buildHash: manifest.buildHash, config: CONFIG } };
}

const failed = (result: SmokeResult) => result.checks.filter((item) => item.status !== "PASS").map((item) => item.name);

/** Change what one path answers with. */
function altered(s3: FakeS3, path: string, change: (response: Response) => Response | Promise<Response>) {
  const fetcher = siteFetcher(s3);
  return async (url: string) => {
    const response = await fetcher(url);
    return new URL(url).pathname === path ? change(response) : response;
  };
}

function withHeader(name: string, value: string) {
  return async (response: Response) => {
    const headers = new Headers(response.headers);
    headers.set(name, value);
    return new Response(await response.arrayBuffer(), { status: response.status, headers });
  };
}

describe("smoke", () => {
  const quick = { versionAttempts: 3, retrySeconds: 0 };

  it("passes on a published site with the six checks of the ADR", async (t) => {
    const { s3, expected } = await published(t);
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher: siteFetcher(s3) });
    assert.equal(result.status, "PASS", JSON.stringify(result.checks));
    assert.deepEqual(
      result.checks.map((item) => item.name),
      ["root_document", "version", "config", "referenced_assets", "spa_route", "cache_control"],
    );
  });

  it("1: fails when / is not a 200", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, "/", () => new Response("error", { status: 500 }));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.ok(failed(result).includes("root_document"));
  });

  it("1: fails when / references no entry script", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, "/", () => new Response("<html></html>", { headers: { "cache-control": "no-cache" } }));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.ok(failed(result).includes("root_document"));
  });

  it("2: retries version.json until the new version arrives", async (t) => {
    const { s3, expected } = await published(t);
    let requests = 0;
    const stale = () =>
      new Response(JSON.stringify({ sha: SHA_B, buildHash: "old" }), { headers: { "cache-control": "no-cache" } });
    const fetcher = altered(s3, "/version.json", (response) => (++requests < 3 ? stale() : response));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.equal(result.status, "PASS", JSON.stringify(result.checks));
    assert.equal(requests, 3);
  });

  for (const [name, change] of [
    ["sha", { sha: SHA_B }],
    ["build hash", { buildHash: "different" }],
  ] as const) {
    it(`2: fails after the retries when the ${name} differs`, async (t) => {
      const { s3, expected } = await published(t);
      const result = await smoke(TARGETS.url, { ...expected, ...change }, { ...quick, fetcher: siteFetcher(s3) });
      assert.deepEqual(failed(result), ["version"]);
      assert.match(result.checks[1].message, /after 3 attempts/);
    });
  }

  for (const [name, change] of [
    ["API base URL", { apiBaseUrl: "/api/v2" }],
    ["allowed modes", { allowedModes: ["demo"] }],
  ] satisfies [string, Partial<typeof CONFIG>][]) {
    it(`3: fails when the served ${name} differs`, async (t) => {
      const { s3, expected } = await published(t);
      const config = { ...CONFIG, ...change };
      const result = await smoke(TARGETS.url, { ...expected, config }, { ...quick, fetcher: siteFetcher(s3) });
      assert.deepEqual(failed(result), ["config"]);
    });
  }

  it("3: fails when the served config is malformed", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, "/config.json", () => new Response("{}", { headers: { "cache-control": "no-cache" } }));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.deepEqual(failed(result), ["config"]);
  });

  it("4: fails when a referenced asset is missing", async (t) => {
    const { s3, expected } = await published(t);
    s3.objects.delete("serving/favicon.svg");
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher: siteFetcher(s3) });
    assert.deepEqual(failed(result), ["referenced_assets"]);
  });

  it("4: fails when an asset is answered with an HTML page", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, "/assets/index-one.js", withHeader("content-type", "text/html"));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.deepEqual(failed(result), ["referenced_assets"]);
  });

  it("5: fails when a client route does not return index.html", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, SPA_ROUTE, () => new Response("not found", { status: 404 }));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.deepEqual(failed(result), ["spa_route"]);
  });

  for (const path of ["/index.html", "/config.json", "/version.json"]) {
    it(`6: fails when ${path} may be cached`, async (t) => {
      const { s3, expected } = await published(t);
      const fetcher = altered(s3, path, withHeader("cache-control", IMMUTABLE));
      const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
      assert.deepEqual(failed(result), ["cache_control"]);
    });
  }

  it("6: fails when a hashed asset is not immutable", async (t) => {
    const { s3, expected } = await published(t);
    const fetcher = altered(s3, "/assets/index-one.css", withHeader("cache-control", "no-cache"));
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.deepEqual(failed(result), ["cache_control"]);
  });

  it("reports every check as failed when the site is unreachable", async (t) => {
    const { expected } = await published(t);
    const fetcher = async (): Promise<Response> => {
      throw new Error("connect ECONNREFUSED");
    };
    const result = await smoke(TARGETS.url, expected, { ...quick, fetcher });
    assert.equal(result.status, "FAIL");
    assert.equal(failed(result).length, 6);
  });

  it("follows same-origin script and link references only", () => {
    const html = buildFiles("one")["index.html"];
    assert.deepEqual(referencedPaths(html, TARGETS.url), {
      scripts: ["/assets/index-one.js"],
      all: ["/favicon.svg", "/assets/index-one.js", "/assets/index-one.css"],
    });
  });
});
