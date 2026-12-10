// npmBuild runs the real npm on a checkout without dependencies.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";

import { npmBuild } from "../../scripts/frontend-deploy/build-or-reuse.ts";
import { SHA_A, temporaryDirectory, writeTree } from "./fakes.ts";

const NODE_BIN = dirname(process.execPath);
const NODE_MAJOR = process.versions.node.split(".")[0];

const BUILD_SCRIPT = `
const fs = require("node:fs");
fs.mkdirSync("dist");
fs.writeFileSync("dist/index.html", "<html></html>");
fs.writeFileSync("dist/env.json", JSON.stringify(Object.keys(process.env)));
`;

function checkout(t: TestContext, nodeVersion = NODE_MAJOR): { directory: string; sha: string } {
  const directory = temporaryDirectory(t);
  writeTree(directory, {
    ".node-version": `${nodeVersion}\n`,
    "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { build: "node build.cjs" } }),
    "package-lock.json": JSON.stringify({
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "fixture", version: "1.0.0" } },
    }),
    "build.cjs": BUILD_SCRIPT,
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
  git("commit", "--quiet", "--message", "fixture");
  return { directory, sha: git("rev-parse", "HEAD") };
}

describe("npmBuild", () => {
  it("builds the checkout without passing credentials to the build", async (t) => {
    const { directory, sha } = checkout(t);
    const secrets = ["AWS_ACCESS_KEY_ID", "AWS_SESSION_TOKEN", "GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
    const saved = secrets.map((name) => [name, process.env[name]] as const);
    t.after(() => {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });
    for (const name of secrets) {
      process.env[name] = "secret";
    }
    const output = await npmBuild(directory, sha, NODE_BIN)();
    assert.equal(output.distDir, join(directory, "dist"));
    assert.equal(output.nodeVersion, process.version);
    const seen: string[] = JSON.parse(readFileSync(join(output.distDir, "env.json"), "utf-8"));
    assert.deepEqual(seen.filter((name) => secrets.includes(name)), []);
  });

  it("refuses a checkout of another commit", async (t) => {
    const { directory } = checkout(t);
    await assert.rejects(npmBuild(directory, SHA_A, NODE_BIN)(), /checkout is at/);
  });

  it("refuses a Node.js version other than the pinned one", async (t) => {
    const { directory, sha } = checkout(t, "1");
    await assert.rejects(npmBuild(directory, sha, NODE_BIN)(), /pins Node\.js 1/);
  });
});
