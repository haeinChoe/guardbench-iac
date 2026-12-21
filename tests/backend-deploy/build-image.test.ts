import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { ECRClient } from "@aws-sdk/client-ecr";

import { checkImage, main, pushImage } from "../../scripts/backend-deploy/build-image.ts";
import type { Deps, DockerPush } from "../../scripts/backend-deploy/build-image.ts";
import { UsageError } from "../../scripts/performance/common.ts";
import { SHA_A, temporaryDirectory } from "../frontend-deploy/fakes.ts";

const REGISTRY = "123456789012.dkr.ecr.ap-northeast-2.amazonaws.com";
const REPOSITORY = "guardbench-dev";
const IMAGE = `${REGISTRY}/${REPOSITORY}:${SHA_A}`;
const DIGEST = `sha256:${"1".repeat(64)}`;

class FakeEcr {
  readonly images = new Map<string, string>();
  readonly calls: { repositoryName: string; imageTag: string }[] = [];
  fail: (repositoryName: string, imageTag: string) => Error | undefined = () => undefined;

  async send(command: any): Promise<any> {
    if (command.constructor.name !== "DescribeImagesCommand") {
      throw new Error(`unsupported command ${command.constructor.name}`);
    }
    const repositoryName: string = command.input.repositoryName;
    const imageTag: string = command.input.imageIds[0].imageTag;
    this.calls.push({ repositoryName, imageTag });
    const failure = this.fail(repositoryName, imageTag);
    if (failure) {
      throw failure;
    }
    const digest = this.images.get(`${repositoryName}:${imageTag}`);
    if (!digest) {
      throw Object.assign(new Error(`image ${repositoryName}:${imageTag} not found`), {
        name: "ImageNotFoundException",
      });
    }
    return { imageDetails: [{ imageDigest: digest, imageTags: [imageTag] }] };
  }

  get client(): ECRClient {
    return this as unknown as ECRClient;
  }
}

function makeDeps(ecr: FakeEcr, dockerPush: DockerPush, outputFile?: string): Deps {
  return {
    ecr: ecr.client,
    dockerPush,
    env: outputFile ? { GITHUB_OUTPUT: outputFile } : {},
  };
}

describe("build-image check", () => {
  it("reports exists=true and outputs the digest when the tag is in ECR", async (t) => {
    const ecr = new FakeEcr();
    ecr.images.set(`${REPOSITORY}:${SHA_A}`, DIGEST);
    const outputFile = join(temporaryDirectory(t), "github-output");
    const code = await main(
      ["check", "--registry", REGISTRY, "--repository", REPOSITORY, "--sha", SHA_A],
      makeDeps(ecr, async () => {
        throw new Error("dockerPush must not run during check");
      }, outputFile),
    );
    assert.equal(code, 0);
    assert.deepEqual(ecr.calls, [{ repositoryName: REPOSITORY, imageTag: SHA_A }]);
    assert.equal(
      readFileSync(outputFile, "utf-8"),
      `exists=true\nimage=${IMAGE}\ndigest=${DIGEST}\n`,
    );
  });

  it("reports exists=false when ECR throws ImageNotFoundException", async (t) => {
    const ecr = new FakeEcr();
    const outputFile = join(temporaryDirectory(t), "github-output");
    const code = await main(
      ["check", "--registry", REGISTRY, "--repository", REPOSITORY, "--sha", SHA_A],
      makeDeps(ecr, async () => {
        throw new Error("dockerPush must not run during check");
      }, outputFile),
    );
    assert.equal(code, 0);
    assert.equal(readFileSync(outputFile, "utf-8"), `exists=false\nimage=${IMAGE}\n`);
  });

  it("fails on any ECR error other than ImageNotFoundException", async () => {
    const ecr = new FakeEcr();
    ecr.fail = () => Object.assign(new Error("access denied"), { name: "AccessDeniedException" });
    await assert.rejects(checkImage(ecr.client, REGISTRY, REPOSITORY, SHA_A), /access denied/);
  });

  it("rejects an invalid sha without calling ECR", async () => {
    const ecr = new FakeEcr();
    await assert.rejects(checkImage(ecr.client, REGISTRY, REPOSITORY, "not-a-sha"), /40 lowercase hexadecimal/);
    assert.deepEqual(ecr.calls, []);
  });
});

describe("build-image push", () => {
  it("pushes the image and confirms its digest with DescribeImages", async (t) => {
    const ecr = new FakeEcr();
    const pushed: string[] = [];
    const outputFile = join(temporaryDirectory(t), "github-output");
    const code = await main(
      ["push", "--registry", REGISTRY, "--repository", REPOSITORY, "--sha", SHA_A],
      makeDeps(
        ecr,
        async (image) => {
          pushed.push(image);
          ecr.images.set(`${REPOSITORY}:${SHA_A}`, DIGEST);
          return { ok: true, output: "" };
        },
        outputFile,
      ),
    );
    assert.equal(code, 0);
    assert.deepEqual(pushed, [IMAGE]);
    assert.deepEqual(ecr.calls, [{ repositoryName: REPOSITORY, imageTag: SHA_A }]);
    assert.equal(readFileSync(outputFile, "utf-8"), `image=${IMAGE}\ndigest=${DIGEST}\n`);
  });

  it("succeeds and returns the ECR digest when a concurrent push already created the tag", async () => {
    const ecr = new FakeEcr();
    ecr.images.set(`${REPOSITORY}:${SHA_A}`, DIGEST);
    const result = await pushImage(ecr.client, REGISTRY, REPOSITORY, SHA_A, async () => ({
      ok: false,
      output: "tag invalid: The image tag already exists and cannot be overwritten because the repository is immutable.",
    }));
    assert.deepEqual(result, { image: IMAGE, digest: DIGEST, alreadyExists: true });
    assert.deepEqual(ecr.calls, [{ repositoryName: REPOSITORY, imageTag: SHA_A }]);
  });

  it("fails when docker push fails and the tag is still absent from ECR", async () => {
    const ecr = new FakeEcr();
    await assert.rejects(
      pushImage(ecr.client, REGISTRY, REPOSITORY, SHA_A, async () => ({
        ok: false,
        output: "denied: Your authorization token has expired",
      })),
      /docker push .* failed: denied: Your authorization token has expired/,
    );
    assert.deepEqual(ecr.calls, [{ repositoryName: REPOSITORY, imageTag: SHA_A }]);
  });

  it("fails on an unknown subcommand", async () => {
    const ecr = new FakeEcr();
    await assert.rejects(
      main(["unknown"], makeDeps(ecr, async () => ({ ok: true, output: "" }))),
      UsageError,
    );
  });
});
