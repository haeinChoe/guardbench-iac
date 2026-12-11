// Doubles for the Frontend deploy tests: S3 buckets in memory, CloudFront, GitHub, and the
// site CloudFront would serve from the serving bucket.

import type { CloudFrontClient } from "@aws-sdk/client-cloudfront";
import type { S3Client } from "@aws-sdk/client-s3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import type { GitHubApi, Targets } from "../../scripts/frontend-deploy/common.ts";
import type { FrontendConfig } from "../../scripts/frontend-deploy/config.ts";
import type { Site } from "../../scripts/frontend-deploy/publish.ts";
import { buildOrReuse } from "../../scripts/frontend-deploy/build-or-reuse.ts";

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const SHA_C = "c".repeat(40);
export const NOW = new Date("2026-01-02T03:04:05Z");
export const CONFIG: FrontendConfig = {
  dataMode: "demo",
  allowedModes: ["api", "demo"],
  apiBaseUrl: "/api/v1",
  environment: "dev",
};

export const TARGETS: Targets = {
  servingBucket: "serving",
  artifactBucket: "artifacts",
  distributionId: "DIST",
  url: "https://site.example",
};

export interface StoredObject {
  body: Buffer;
  contentType?: string;
  cacheControl?: string;
}

export class FakeS3 {
  readonly objects = new Map<string, StoredObject>();
  /** Writes, deletes and invalidations in the order they happened. */
  readonly events: string[] = [];
  /** Return an error to make a call fail. */
  fail: (command: string, bucket: string, key: string) => Error | undefined = () => undefined;
  pageSize = 1000;

  async send(command: any): Promise<any> {
    const name: string = command.constructor.name;
    const { Bucket, Key, Prefix, ContinuationToken, Body, ContentType, CacheControl } = command.input;
    const failure = this.fail(name, Bucket, Key);
    if (failure) {
      throw failure;
    }
    const id = `${Bucket}/${Key}`;
    if (name === "PutObjectCommand") {
      this.objects.set(id, { body: Buffer.from(Body), contentType: ContentType, cacheControl: CacheControl });
      this.events.push(`put ${id}`);
      return {};
    }
    if (name === "GetObjectCommand" || name === "HeadObjectCommand") {
      const object = this.objects.get(id);
      if (!object) {
        throw Object.assign(new Error(`no such key ${id}`), { name: "NoSuchKey" });
      }
      return { ContentLength: object.body.length, Body: { transformToByteArray: async () => object.body } };
    }
    if (name === "ListObjectsV2Command") {
      const keys = this.keys(Bucket).filter((key) => key.startsWith(Prefix ?? ""));
      const after = ContinuationToken ? keys.filter((key) => key > ContinuationToken) : keys;
      const page = after.slice(0, this.pageSize);
      return {
        Contents: page.map((key) => ({ Key: key })),
        IsTruncated: after.length > page.length,
        NextContinuationToken: page.at(-1),
      };
    }
    if (name === "DeleteObjectCommand") {
      this.objects.delete(id);
      this.events.push(`delete ${id}`);
      return {};
    }
    throw new Error(`unsupported command ${name}`);
  }

  keys(bucket: string): string[] {
    return [...this.objects.keys()]
      .filter((id) => id.startsWith(`${bucket}/`))
      .map((id) => id.slice(bucket.length + 1))
      .sort();
  }

  text(bucket: string, key: string): string {
    const object = this.objects.get(`${bucket}/${key}`);
    if (!object) {
      throw new Error(`no object ${bucket}/${key}`);
    }
    return object.body.toString("utf-8");
  }

  get client(): S3Client {
    return this as unknown as S3Client;
  }
}

export class FakeCloudFront {
  readonly paths: string[][] = [];
  /** How many polls report InProgress before the invalidation completes. */
  pending = 1;
  polls = 0;
  private readonly events: string[];

  constructor(events: string[] = []) {
    this.events = events;
  }

  async send(command: any): Promise<any> {
    const name: string = command.constructor.name;
    if (name === "CreateInvalidationCommand") {
      this.paths.push(command.input.InvalidationBatch.Paths.Items);
      this.events.push("invalidate");
      this.polls = 0;
      return { Invalidation: { Id: "INV", Status: "InProgress" } };
    }
    if (name === "GetInvalidationCommand") {
      this.polls += 1;
      return { Invalidation: { Id: "INV", Status: this.polls >= this.pending ? "Completed" : "InProgress" } };
    }
    throw new Error(`unsupported command ${name}`);
  }

  get client(): CloudFrontClient {
    return this as unknown as CloudFrontClient;
  }
}

/** GitHub with a list of deployments (newest first) and their status histories. */
export function fakeDeployments(
  deployments: { sha: string; states: string[] }[],
): GitHubApi & { paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    async request(_method, path) {
      paths.push(path);
      const status = /\/deployments\/(\d+)\/statuses/.exec(path);
      if (status) {
        return deployments[Number(status[1])].states.map((state) => ({ state }));
      }
      const page = Number(new URL(path, "https://api.github.com").searchParams.get("page"));
      return deployments.map((item, id) => ({ id, payload: { sha: item.sha } })).slice((page - 1) * 100, page * 100);
    },
  };
}

export function site(s3 = new FakeS3(), cloudfront = new FakeCloudFront(s3.events)): Site {
  return { s3: s3.client, cloudfront: cloudfront.client, targets: TARGETS, waiting: { pollSeconds: 0 }, now: () => NOW };
}

export function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "frontend-deploy-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content, "utf-8");
  }
}

/** The files of a build whose entry script and stylesheet carry `label` in their names. */
export function buildFiles(label: string): Record<string, string> {
  return {
    "index.html": `<!doctype html><html><head>
<link rel="icon" href="/favicon.svg" />
<link rel="preconnect" href="https://fonts.example" />
<link rel="stylesheet" href="https://fonts.example/css" />
<script type="module" crossorigin src="/assets/index-${label}.js"></script>
<link rel="stylesheet" crossorigin href="/assets/index-${label}.css">
</head><body><div id="root"></div></body></html>
`,
    "favicon.svg": "<svg/>",
    [`assets/index-${label}.js`]: `console.log("${label}")`,
    [`assets/index-${label}.css`]: `body{}/*${label}*/`,
    "assets/vendor-shared.js": "export default 1",
  };
}

/** Store a build of `sha` in the artifact bucket the way build-or-reuse does. */
export async function storeBuild(t: TestContext, s3: FakeS3, sha: string, files: Record<string, string>) {
  const dist = temporaryDirectory(t);
  writeTree(dist, files);
  const result = await buildOrReuse(
    s3.client,
    TARGETS.artifactBucket,
    sha,
    async () => ({ distDir: dist, nodeVersion: "v22.0.0" }),
    () => NOW,
  );
  return result.manifest;
}

/**
 * What CloudFront serves from the serving bucket: the object and its headers, with
 * extensionless paths rewritten to index.html.
 */
export function siteFetcher(s3: FakeS3): (url: string) => Promise<Response> {
  return async (url) => {
    const path = new URL(url).pathname;
    const last = path.slice(path.lastIndexOf("/") + 1);
    const key = last.includes(".") ? path.slice(1) : "index.html";
    const object = s3.objects.get(`${TARGETS.servingBucket}/${key}`);
    if (!object) {
      return new Response("denied", { status: 403 });
    }
    return new Response(new Uint8Array(object.body), {
      headers: { "content-type": object.contentType ?? "", "cache-control": object.cacheControl ?? "" },
    });
  };
}
