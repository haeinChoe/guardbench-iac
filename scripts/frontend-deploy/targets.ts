// Read the deploy targets Terraform recorded in SSM Parameter Store.

import { GetParameterCommand } from "@aws-sdk/client-ssm";
import type { SSMClient } from "@aws-sdk/client-ssm";

import { parseCli, requiredString, writeJson } from "../performance/common.ts";
import { runDeployScript } from "./common.ts";
import type { Deps, Targets } from "./common.ts";

const PARAMETERS: Record<keyof Targets, string> = {
  servingBucket: "serving-bucket",
  artifactBucket: "artifact-bucket",
  distributionId: "distribution-id",
  url: "url",
};

export async function readTargets(ssm: SSMClient, prefix: string): Promise<Targets> {
  const targets: Partial<Targets> = {};
  for (const [field, name] of Object.entries(PARAMETERS) as [keyof Targets, string][]) {
    const path = `${prefix.replace(/\/+$/, "")}/${name}`;
    const response = await ssm.send(new GetParameterCommand({ Name: path }));
    const value = response.Parameter?.Value;
    if (!value) {
      throw new Error(`SSM parameter ${path} is empty`);
    }
    targets[field] = value;
  }
  return targets as Targets;
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { "parameter-prefix": requiredString, output: requiredString });
  writeJson(args.output, await readTargets(deps.ssm, args["parameter-prefix"]));
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
