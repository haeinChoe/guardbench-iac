// Put a stored build on the site: assets first (nothing is deleted), check they arrived, then
// replace the entry files and invalidate them. Until the entry files change, the site keeps
// serving the version it had.

import { HeadObjectCommand } from "@aws-sdk/client-s3";
import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import type { S3Client } from "@aws-sdk/client-s3";

import { iso, isObject, log, parseCli, requiredString, writeJson } from "../performance/common.ts";
import {
  CONFIG_KEY,
  distKey,
  ENTRY_FILES,
  INDEX_KEY,
  invalidateEntryFiles,
  manifestKey,
  putSiteFile,
  readManifest,
  readObject,
  readTargetsFile,
  readText,
  runDeployScript,
  VERSION_KEY,
} from "./common.ts";
import type { BuildManifest, Deps, Targets, Waiting } from "./common.ts";
import { readConfig } from "./config.ts";
import type { FrontendConfig } from "./config.ts";

/** What was live before this deploy, kept so that restore can bring it back. */
export interface PreviousVersion {
  sha: string;
  buildHash: string;
  /** The served config.json as it was, or null when there was none. */
  config: string | null;
}

export interface PublishState {
  sha: string;
  previous: PreviousVersion | null;
}

export interface Site {
  s3: S3Client;
  cloudfront: CloudFrontClient;
  targets: Targets;
  waiting?: Waiting;
  now?: () => Date;
}

export async function readLiveVersion(s3: S3Client, bucket: string): Promise<PreviousVersion | null> {
  const text = await readText(s3, bucket, VERSION_KEY);
  if (text === null) {
    return null;
  }
  let version: unknown;
  try {
    version = JSON.parse(text);
  } catch {
    version = null;
  }
  if (!isObject(version) || !/^[0-9a-f]{40}$/.test(String(version.sha)) || typeof version.buildHash !== "string") {
    log(`warning: the served ${VERSION_KEY} is not readable; there is no previous version to restore`);
    return null;
  }
  return { sha: String(version.sha), buildHash: version.buildHash, config: await readText(s3, bucket, CONFIG_KEY) };
}

async function readBuildFile(site: Site, sha: string, path: string): Promise<Uint8Array> {
  const bytes = await readObject(site.s3, site.targets.artifactBucket, distKey(sha, path));
  if (bytes === null) {
    throw new Error(`the stored build of ${sha} is missing ${path}`);
  }
  return bytes;
}

/** Upload every file of a build except the entry files, then confirm each one is there. */
export async function uploadAssets(site: Site, manifest: BuildManifest): Promise<void> {
  const sizes = new Map<string, number>();
  for (const path of manifest.files.filter((file) => !ENTRY_FILES.includes(file))) {
    const bytes = await readBuildFile(site, manifest.sha, path);
    await putSiteFile(site.s3, site.targets.servingBucket, path, bytes);
    sizes.set(path, bytes.length);
  }
  for (const [path, size] of sizes) {
    const head = await site.s3.send(new HeadObjectCommand({ Bucket: site.targets.servingBucket, Key: path }));
    if (head.ContentLength !== size) {
      throw new Error(`uploaded ${path} has ${head.ContentLength} bytes, expected ${size}`);
    }
  }
}

/** Replace index.html, config.json and version.json, in that order, and invalidate them. */
export async function switchEntryFiles(site: Site, manifest: BuildManifest, config: string): Promise<void> {
  const index = await readBuildFile(site, manifest.sha, INDEX_KEY);
  const now = site.now ?? (() => new Date());
  const version = { sha: manifest.sha, buildHash: manifest.buildHash, deployedAt: iso(now()) };
  const bucket = site.targets.servingBucket;
  await putSiteFile(site.s3, bucket, INDEX_KEY, index);
  await putSiteFile(site.s3, bucket, CONFIG_KEY, config);
  await putSiteFile(site.s3, bucket, VERSION_KEY, `${JSON.stringify(version, null, 2)}\n`);
  await invalidateEntryFiles(site.cloudfront, site.targets.distributionId, site.waiting);
}

export function serializeConfig(config: FrontendConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * `recordState` is called with what is live now before anything is written, so a failure at any
 * later point can be undone.
 */
export async function publish(
  site: Site,
  sha: string,
  config: FrontendConfig,
  recordState: (state: PublishState) => void,
): Promise<BuildManifest> {
  const manifest = await readManifest(site.s3, site.targets.artifactBucket, sha);
  if (manifest === null) {
    throw new Error(`there is no stored build: ${manifestKey(sha)}`);
  }
  recordState({ sha, previous: await readLiveVersion(site.s3, site.targets.servingBucket) });
  await uploadAssets(site, manifest);
  await switchEntryFiles(site, manifest, serializeConfig(config));
  return manifest;
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, {
    sha: requiredString,
    targets: requiredString,
    config: requiredString,
    "state-output": requiredString,
  });
  const config = readConfig(args.config);
  const site: Site = { s3: deps.s3, cloudfront: deps.cloudfront, targets: readTargetsFile(args.targets) };
  const manifest = await publish(site, args.sha, config, (state) => writeJson(args["state-output"], state));
  console.log(`published: ${manifest.sha} ${manifest.buildHash}`);
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
