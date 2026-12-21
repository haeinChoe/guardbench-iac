// Check whether a Backend commit image already exists in ECR, or push a newly built local
// image and confirm its digest. AWS configuration comes from the environment only.

import { DescribeImagesCommand, ECRClient } from "@aws-sdk/client-ecr";
import { spawnSync } from "node:child_process";

import { assertSha, setOutput } from "../deploy/common.ts";
import { describeError, parseCli, requiredString, UsageError, withUsageErrors } from "../performance/common.ts";

export interface CheckResult {
  exists: boolean;
  image: string;
  digest: string | null;
}

export interface PushCommandResult {
  ok: boolean;
  output: string;
}

export type DockerPush = (image: string) => Promise<PushCommandResult>;

export interface PushResult {
  image: string;
  digest: string;
  alreadyExists: boolean;
}

export interface Deps {
  ecr: ECRClient;
  dockerPush: DockerPush;
  env: Record<string, string | undefined>;
}

export function imageReference(registry: string, repository: string, sha: string): string {
  assertSha(sha);
  const host = registry.replace(/\/+$/, "");
  if (!host) {
    throw new UsageError("--registry must not be empty");
  }
  if (!repository) {
    throw new UsageError("--repository must not be empty");
  }
  return `${host}/${repository}:${sha}`;
}

/** Return the image digest for `sha`, or null when the tag does not exist in ECR. */
export async function findImageDigest(ecr: ECRClient, repository: string, sha: string): Promise<string | null> {
  try {
    const response = await ecr.send(
      new DescribeImagesCommand({
        repositoryName: repository,
        imageIds: [{ imageTag: sha }],
      }),
    );
    const detail = response.imageDetails?.[0];
    if (!detail) {
      return null;
    }
    if (!detail.imageDigest) {
      throw new Error(`ECR returned ${repository}:${sha} without an image digest`);
    }
    return detail.imageDigest;
  } catch (exc) {
    if ((exc as Error).name === "ImageNotFoundException") {
      return null;
    }
    throw exc;
  }
}

export async function checkImage(
  ecr: ECRClient,
  registry: string,
  repository: string,
  sha: string,
): Promise<CheckResult> {
  const image = imageReference(registry, repository, sha);
  const digest = await findImageDigest(ecr, repository, sha);
  return { exists: digest !== null, image, digest };
}

export async function pushImage(
  ecr: ECRClient,
  registry: string,
  repository: string,
  sha: string,
  dockerPush: DockerPush,
): Promise<PushResult> {
  const image = imageReference(registry, repository, sha);
  const pushed = await dockerPush(image);
  if (!pushed.ok) {
    // Tags are immutable, so a concurrent run pushing the same SHA causes docker push to fail.
    // Re-checking ECR distinguishes that race from a genuine push failure.
    const existing = await findImageDigest(ecr, repository, sha);
    if (existing !== null) {
      return { image, digest: existing, alreadyExists: true };
    }
    throw new Error(`docker push ${image} failed${pushed.output ? `: ${pushed.output}` : ""}`);
  }
  const digest = await findImageDigest(ecr, repository, sha);
  if (digest === null) {
    throw new Error(`pushed ${image}, but ECR DescribeImages did not find it`);
  }
  return { image, digest, alreadyExists: false };
}

export async function runDockerPush(image: string): Promise<PushCommandResult> {
  const completed = spawnSync("docker", ["push", image], { encoding: "utf-8" });
  if (completed.stdout) {
    process.stdout.write(completed.stdout);
  }
  if (completed.stderr) {
    process.stderr.write(completed.stderr);
  }
  if (completed.error) {
    return { ok: false, output: completed.error.message };
  }
  const output = `${completed.stderr ?? ""}\n${completed.stdout ?? ""}`.trim();
  return { ok: completed.status === 0, output };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "push") {
    throw new UsageError("expected a command: check or push");
  }
  const args = parseCli(rest, {
    registry: requiredString,
    repository: requiredString,
    sha: requiredString,
  });
  if (command === "check") {
    const result = await checkImage(deps.ecr, args.registry, args.repository, args.sha);
    setOutput(deps.env, "exists", result.exists ? "true" : "false");
    setOutput(deps.env, "image", result.image);
    if (result.digest !== null) {
      setOutput(deps.env, "digest", result.digest);
    }
    console.log(result.exists ? `exists: ${result.image} ${result.digest}` : `missing: ${result.image}`);
    return 0;
  }
  const result = await pushImage(deps.ecr, args.registry, args.repository, args.sha, deps.dockerPush);
  setOutput(deps.env, "image", result.image);
  setOutput(deps.env, "digest", result.digest);
  console.log(`${result.alreadyExists ? "already exists" : "pushed"}: ${result.image} ${result.digest}`);
  return 0;
}

if (import.meta.main) {
  const deps: Deps = {
    ecr: new ECRClient({}),
    dockerPush: runDockerPush,
    env: process.env,
  };
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), deps));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  } finally {
    deps.ecr.destroy();
  }
}
