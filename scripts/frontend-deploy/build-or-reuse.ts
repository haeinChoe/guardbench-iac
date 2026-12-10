// One build per Frontend commit. A build kept in the artifact bucket is reused; otherwise the
// checked-out commit is built and stored. build.json is written last, so its presence means
// the stored build is complete.

import { PutObjectCommand } from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";

import { iso, optionalString, parseCli, requiredString, writeJson } from "../performance/common.ts";
import {
  assertSha,
  contentTypeFor,
  distKey,
  INDEX_KEY,
  manifestKey,
  readManifest,
  readTargetsFile,
  runDeployScript,
} from "./common.ts";
import type { BuildManifest, Deps } from "./common.ts";

export interface BuildOutput {
  distDir: string;
  nodeVersion: string;
}

export type Builder = () => Promise<BuildOutput>;

export interface BuildResult {
  reused: boolean;
  manifest: BuildManifest;
}

/** A hash of every file path and content, independent of listing order and timestamps. */
export function computeBuildHash(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    const content = createHash("sha256").update(files.get(path) as Uint8Array).digest("hex");
    hash.update(`${content}  ${path}\n`);
  }
  return hash.digest("hex");
}

function readTree(root: string): Map<string, Uint8Array> {
  const base = resolve(root);
  const files = new Map<string, Uint8Array>();
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files.set(path.slice(base.length + 1).split(sep).join("/"), readFileSync(path));
    }
  }
  return files;
}

export async function buildOrReuse(
  s3: S3Client,
  bucket: string,
  sha: string,
  build: Builder,
  now: () => Date = () => new Date(),
): Promise<BuildResult> {
  assertSha(sha);
  const stored = await readManifest(s3, bucket, sha);
  if (stored !== null) {
    return { reused: true, manifest: stored };
  }
  // A failing build throws here, before anything is written.
  const output = await build();
  const files = readTree(output.distDir);
  if (!files.has(INDEX_KEY)) {
    throw new Error(`the build output has no ${INDEX_KEY}: ${output.distDir}`);
  }
  const manifest: BuildManifest = {
    sha,
    buildHash: computeBuildHash(files),
    files: [...files.keys()].sort(),
    nodeVersion: output.nodeVersion,
    builtAt: iso(now()),
  };
  for (const path of manifest.files) {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: distKey(sha, path),
        Body: files.get(path),
        ContentType: contentTypeFor(path),
      }),
    );
  }
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: manifestKey(sha),
      Body: `${JSON.stringify(manifest, null, 2)}\n`,
      ContentType: contentTypeFor("build.json"),
    }),
  );
  return { reused: false, manifest };
}

/**
 * Build the checkout in `source` with `npm ci && npm run build`, using the Node.js in `nodeBin`.
 * The build runs the Frontend's code and its dependencies' code, so it gets a fresh environment:
 * no AWS credentials, no GitHub tokens.
 */
export function npmBuild(source: string, sha: string, nodeBin: string): Builder {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "frontend-build-home-"));
    const env = {
      PATH: [nodeBin, "/usr/local/bin", "/usr/bin", "/bin"].join(delimiter),
      HOME: home,
      CI: "true",
      LANG: "C.UTF-8",
    };
    const run = (command: string, args: string[], capture = false): string => {
      const completed = spawnSync(command, args, {
        cwd: source,
        env,
        encoding: "utf-8",
        stdio: capture ? "pipe" : "inherit",
      });
      if (completed.status !== 0) {
        throw new Error(`${command} ${args.join(" ")} failed (${completed.status ?? completed.error?.message})`);
      }
      return (completed.stdout ?? "").trim();
    };
    try {
      const head = run("git", ["-c", `safe.directory=${resolve(source)}`, "rev-parse", "HEAD"], true);
      if (head !== sha) {
        throw new Error(`the Frontend checkout is at ${head}, not ${sha}`);
      }
      const pinned = readFileSync(join(source, ".node-version"), "utf-8").trim().replace(/^v/, "");
      const nodeVersion = run("node", ["--version"], true);
      if (!`${nodeVersion.replace(/^v/, "")}.`.startsWith(`${pinned}.`)) {
        throw new Error(`the Frontend pins Node.js ${pinned}, but the build would use ${nodeVersion}`);
      }
      run("npm", ["ci"]);
      run("npm", ["run", "build"]);
      return { distDir: join(source, "dist"), nodeVersion };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, {
    sha: requiredString,
    targets: requiredString,
    source: requiredString,
    "node-bin": optionalString,
    output: requiredString,
  });
  const targets = readTargetsFile(args.targets);
  const nodeBin = args["node-bin"] ?? dirname(process.execPath);
  const result = await buildOrReuse(deps.s3, targets.artifactBucket, args.sha, npmBuild(args.source, args.sha, nodeBin));
  writeJson(args.output, { sha: args.sha, buildHash: result.manifest.buildHash, reused: result.reused });
  console.log(`${result.reused ? "reused" : "built"}: ${args.sha} ${result.manifest.buildHash}`);
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
