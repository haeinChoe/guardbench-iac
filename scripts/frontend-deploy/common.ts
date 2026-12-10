// Shared parts of the Frontend deploy scripts (ADR 0002): object names, cache headers, the build
// manifest, and the AWS and GitHub access. AWS configuration comes from the environment only.

import { CloudFrontClient, CreateInvalidationCommand, GetInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SSMClient } from "@aws-sdk/client-ssm";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { extname } from "node:path";

import { describeError, isObject, readJson, sleep, withUsageErrors } from "../performance/common.ts";

export const FRONTEND_REPOSITORY = "haeinChoe/guardbench-frontend";
export const FRONTEND_BRANCH = "dev";
export const DEPLOY_ENVIRONMENT = "dev";
export const DEPLOY_TASK = "deploy:frontend";

export const INDEX_KEY = "index.html";
export const CONFIG_KEY = "config.json";
export const VERSION_KEY = "version.json";
/** Replaced last, in this order, and never cached. version.json goes last: it names what is live. */
export const ENTRY_FILES: readonly string[] = [INDEX_KEY, CONFIG_KEY, VERSION_KEY];
export const ASSET_PREFIX = "assets/";

export const NO_CACHE = "no-cache";
export const IMMUTABLE = "public, max-age=31536000, immutable";

/** Only files under assets/ carry a content hash in their name, so only they may be cached forever. */
export function cacheControlFor(path: string): string {
  return path.startsWith(ASSET_PREFIX) ? IMMUTABLE : NO_CACHE;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
};

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export function assertSha(sha: string): string {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`sha must be 40 lowercase hexadecimal characters, got '${sha}'`);
  }
  return sha;
}

// --- build manifest (artifact bucket) -------------------------------------------------

export interface BuildManifest {
  sha: string;
  buildHash: string;
  /** Paths relative to dist/. */
  files: string[];
  nodeVersion: string;
  builtAt: string;
}

export function manifestKey(sha: string): string {
  return `frontend/${sha}/build.json`;
}

export function distKey(sha: string, file: string): string {
  return `frontend/${sha}/dist/${file}`;
}

function isRelativeFile(value: unknown): value is string {
  return (
    typeof value === "string" && value !== "" && !value.split("/").some((part) => ["", ".", ".."].includes(part))
  );
}

export function parseManifest(text: string, sha: string): BuildManifest {
  const value: unknown = JSON.parse(text);
  if (
    !isObject(value) ||
    value.sha !== sha ||
    typeof value.buildHash !== "string" ||
    !Array.isArray(value.files) ||
    !value.files.every(isRelativeFile) ||
    !value.files.includes(INDEX_KEY) ||
    typeof value.nodeVersion !== "string" ||
    typeof value.builtAt !== "string"
  ) {
    throw new Error(`${manifestKey(sha)} is not a build manifest of ${sha}`);
  }
  return value as unknown as BuildManifest;
}

// --- S3 -------------------------------------------------------------------------------

/** The object's bytes, or null when the key does not exist (needs s3:ListBucket to tell). */
export async function readObject(s3: S3Client, bucket: string, key: string): Promise<Uint8Array | null> {
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return await (object.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
  } catch (exc) {
    if ((exc as Error).name === "NoSuchKey") {
      return null;
    }
    throw exc;
  }
}

export async function readText(s3: S3Client, bucket: string, key: string): Promise<string | null> {
  const bytes = await readObject(s3, bucket, key);
  return bytes === null ? null : Buffer.from(bytes).toString("utf-8");
}

export async function readManifest(s3: S3Client, bucket: string, sha: string): Promise<BuildManifest | null> {
  const text = await readText(s3, bucket, manifestKey(sha));
  return text === null ? null : parseManifest(text, sha);
}

/** Write a file of the site, with the content type and cache header its path calls for. */
export async function putSiteFile(s3: S3Client, bucket: string, path: string, body: Uint8Array | string): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: path,
      Body: body,
      ContentType: contentTypeFor(path),
      CacheControl: cacheControlFor(path),
    }),
  );
}

// --- CloudFront -----------------------------------------------------------------------

export const INVALIDATION_POLL_SECONDS = 5;
export const INVALIDATION_ATTEMPTS = 120;

export interface Waiting {
  pollSeconds?: number;
  attempts?: number;
}

/** Invalidate the entry files and wait until CloudFront reports the invalidation as completed. */
export async function invalidateEntryFiles(
  cloudfront: CloudFrontClient,
  distributionId: string,
  waiting: Waiting = {},
): Promise<void> {
  const { pollSeconds = INVALIDATION_POLL_SECONDS, attempts = INVALIDATION_ATTEMPTS } = waiting;
  const paths = ENTRY_FILES.map((file) => `/${file}`);
  const created = await cloudfront.send(
    new CreateInvalidationCommand({
      DistributionId: distributionId,
      InvalidationBatch: { CallerReference: randomUUID(), Paths: { Quantity: paths.length, Items: paths } },
    }),
  );
  const id = created.Invalidation?.Id;
  let status = created.Invalidation?.Status;
  for (let attempt = 0; status !== "Completed"; attempt += 1) {
    if (attempt >= attempts) {
      throw new Error(`invalidation ${id} did not complete (last status ${status})`);
    }
    await sleep(pollSeconds);
    const current = await cloudfront.send(new GetInvalidationCommand({ DistributionId: distributionId, Id: id }));
    status = current.Invalidation?.Status;
  }
}

// --- GitHub ---------------------------------------------------------------------------

export interface GitHubApi {
  request(method: "GET" | "POST", path: string, body?: unknown): Promise<any>;
}

export function githubApi(token: string | undefined, baseUrl = "https://api.github.com"): GitHubApi {
  return {
    async request(method, path, body) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`GitHub ${method} ${path} returned ${response.status}: ${(await response.text()).slice(0, 500)}`);
      }
      return response.json();
    },
  };
}

// --- command line ---------------------------------------------------------------------

export interface Targets {
  servingBucket: string;
  artifactBucket: string;
  distributionId: string;
  url: string;
}

export function readTargetsFile(path: string): Targets {
  return readJson(path) as unknown as Targets;
}

export interface Deps {
  s3: S3Client;
  cloudfront: CloudFrontClient;
  ssm: SSMClient;
  github: GitHubApi;
  env: Record<string, string | undefined>;
}

/** Run a CLI `main` with real clients. Exit code 0 success, 1 failure, 2 usage error. */
export async function runDeployScript(main: (argv: string[], deps: Deps) => Promise<number>): Promise<void> {
  const deps: Deps = {
    s3: new S3Client({}),
    cloudfront: new CloudFrontClient({}),
    ssm: new SSMClient({}),
    github: githubApi(process.env.GITHUB_TOKEN, process.env.GITHUB_API_URL),
    env: process.env,
  };
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), deps));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  } finally {
    deps.s3.destroy();
    deps.cloudfront.destroy();
    deps.ssm.destroy();
  }
}

/** Set a step output when running in GitHub Actions. */
export function setOutput(env: Record<string, string | undefined>, name: string, value: string): void {
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  }
}
