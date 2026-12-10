// The run's Step Summary, from whatever result files the earlier steps managed to write.

import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { parseCli, readJson, requiredString } from "../performance/common.ts";
import type { Dict } from "../performance/common.ts";
import { runDeployScript } from "./common.ts";
import type { Deps } from "./common.ts";

export function renderSummary(sha: string, build: Dict | null, smoke: Dict | null, restore: Dict | null): string {
  const lines = [
    "## Frontend deploy",
    "",
    `- sha: \`${sha}\``,
    `- buildHash: ${build ? `\`${build.buildHash}\`` : "no build"}`,
    `- stored build reused: ${build ? (build.reused ? "yes" : "no") : "no build"}`,
    `- smoke check: ${smoke ? smoke.status : "not run"}`,
    `- restore: ${restore ? `${restore.restored ? "restored" : "not restored"} (${restore.message})` : "not needed or not run"}`,
  ];
  if (smoke) {
    lines.push("", "| check | result | detail |", "| --- | --- | --- |");
    for (const item of smoke.checks) {
      lines.push(`| ${item.name} | ${item.status} | ${String(item.message).replaceAll("|", "\\|").replaceAll("\n", " ")} |`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, { sha: requiredString, "work-dir": requiredString });
  const read = (name: string): Dict | null => {
    const path = join(args["work-dir"], name);
    return existsSync(path) ? readJson(path) : null;
  };
  const text = renderSummary(args.sha, read("build-result.json"), read("smoke.json"), read("restore.json"));
  if (deps.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(deps.env.GITHUB_STEP_SUMMARY, text);
  }
  console.log(text);
  return 0;
}

if (import.meta.main) {
  await runDeployScript(main);
}
