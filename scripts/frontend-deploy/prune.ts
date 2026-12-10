// Delete served assets that no retained version uses. Retained: the current commit and the most
// recent successfully deployed ones. Versions share assets, and open browsers still ask for the
// previous version's files. Only keys under assets/ are ever deleted.

import { DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import type { S3Client } from "@aws-sdk/client-s3";

import { isObject, numberOption, parseCli, requiredString, UsageError } from "../performance/common.ts";
import {
  ASSET_PREFIX,
  assertSha,
  DEPLOY_ENVIRONMENT,
  DEPLOY_TASK,
  readManifest,
  readTargetsFile,
  runDeployScript,
} from "./common.ts";
import type { Deps, GitHubApi, Targets } from "./common.ts";

export const RETAINED_VERSIONS = 5;
const PAGE_SIZE = 100;

function payloadSha(payload: unknown): string | null {
  let value = payload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return isObject(value) && typeof value.sha === "string" && /^[0-9a-f]{40}$/.test(value.sha) ? value.sha : null;
}

/** The distinct Frontend commits of the most recent successful deployments, newest first. */
export async function successfulShas(github: GitHubApi, repository: string, limit: number): Promise<string[]> {
  const shas: string[] = [];
  const query = `environment=${DEPLOY_ENVIRONMENT}&task=${encodeURIComponent(DEPLOY_TASK)}&per_page=${PAGE_SIZE}`;
  for (let page = 1; shas.length < limit; page += 1) {
    const deployments: any[] = await github.request("GET", `/repos/${repository}/deployments?${query}&page=${page}`);
    for (const deployment of deployments) {
      const sha = payloadSha(deployment.payload);
      if (sha === null || shas.includes(sha)) {
        continue;
      }
      // GitHub marks an earlier success "inactive" later, so look at the whole status history.
      const statuses: any[] = await github.request(
        "GET",
        `/repos/${repository}/deployments/${deployment.id}/statuses?per_page=${PAGE_SIZE}`,
      );
      if (statuses.some((status) => status.state === "success")) {
        shas.push(sha);
        if (shas.length >= limit) {
          break;
        }
      }
    }
    if (deployments.length < PAGE_SIZE) {
      break;
    }
  }
  return shas;
}

export interface PruneResult {
  deleted: string[];
  /** Set when nothing was deleted because the files in use could not be determined. */
  skipped: string | null;
}

export async function prune(s3: S3Client, targets: Targets, retained: readonly string[]): Promise<PruneResult> {
  const inUse = new Set<string>();
  for (const sha of new Set(retained)) {
    const manifest = await readManifest(s3, targets.artifactBucket, sha);
    if (manifest === null) {
      return { deleted: [], skipped: `the build of ${sha} is not stored, so its assets are unknown` };
    }
    for (const file of manifest.files) {
      inUse.add(file);
    }
  }
  const unused: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: targets.servingBucket, Prefix: ASSET_PREFIX, ContinuationToken: token }),
    );
    for (const item of page.Contents ?? []) {
      const key = item.Key as string;
      if (key.startsWith(ASSET_PREFIX) && !inUse.has(key)) {
        unused.push(key);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  for (const key of unused) {
    await s3.send(new DeleteObjectCommand({ Bucket: targets.servingBucket, Key: key }));
  }
  return { deleted: unused.sort(), skipped: null };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { sha: requiredString, targets: requiredString, retain: numberOption(RETAINED_VERSIONS) });
  const repository = deps.env.GITHUB_REPOSITORY;
  if (!repository) {
    throw new UsageError("GITHUB_REPOSITORY is not set");
  }
  if (!Number.isInteger(args.retain) || args.retain < 1) {
    throw new UsageError("--retain must be a positive integer");
  }
  const retained = [assertSha(args.sha), ...(await successfulShas(deps.github, repository, args.retain))];
  const result = await prune(deps.s3, readTargetsFile(args.targets), retained);
  if (result.skipped !== null) {
    console.log(`::warning::asset cleanup skipped: ${result.skipped}`);
    return 0;
  }
  console.log(`deleted ${result.deleted.length} unused asset(s)`);
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
