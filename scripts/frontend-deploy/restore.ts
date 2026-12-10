// Bring the previous version back after a failed publish or smoke check, from its stored build
// and the config.json it was served with.

import { existsSync } from "node:fs";

import { parseCli, readJson, requiredString, writeJson } from "../performance/common.ts";
import { manifestKey, readManifest, readTargetsFile, runDeployScript } from "./common.ts";
import type { Deps } from "./common.ts";
import { readConfig } from "./config.ts";
import type { FrontendConfig } from "./config.ts";
import { serializeConfig, switchEntryFiles, uploadAssets } from "./publish.ts";
import type { PublishState, Site } from "./publish.ts";

export interface RestoreResult {
  restored: boolean;
  previousSha: string | null;
  message: string;
}

/** `fallbackConfig` is used only when the previous version was served without a config.json. */
export async function restore(site: Site, state: PublishState, fallbackConfig: FrontendConfig): Promise<RestoreResult> {
  const previous = state.previous;
  if (previous === null) {
    return { restored: false, previousSha: null, message: "there is no previous version to restore" };
  }
  const manifest = await readManifest(site.s3, site.targets.artifactBucket, previous.sha);
  if (manifest === null) {
    return {
      restored: false,
      previousSha: previous.sha,
      message: `the previous build is no longer stored: ${manifestKey(previous.sha)}`,
    };
  }
  await uploadAssets(site, manifest);
  await switchEntryFiles(site, manifest, previous.config ?? serializeConfig(fallbackConfig));
  return { restored: true, previousSha: previous.sha, message: `restored ${previous.sha}` };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, {
    state: requiredString,
    targets: requiredString,
    config: requiredString,
    output: requiredString,
  });
  // publish records the state before its first write; without it the site was not touched.
  if (!existsSync(args.state)) {
    writeJson(args.output, { restored: false, previousSha: null, message: "nothing was published" });
    console.log("nothing was published; the site was not changed");
    return 0;
  }
  const site: Site = { s3: deps.s3, cloudfront: deps.cloudfront, targets: readTargetsFile(args.targets) };
  const state = readJson(args.state) as unknown as PublishState;
  const result = await restore(site, state, readConfig(args.config));
  writeJson(args.output, result);
  console.log(result.message);
  return result.restored ? 0 : 1;
}

if (import.meta.main) {
  await runDeployScript(main);
}
