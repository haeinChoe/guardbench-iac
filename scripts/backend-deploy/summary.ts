// The run's Step Summary, from the result files of deploy.ts and restore.

import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import { describeError, parseCli, readJson, requiredString, withUsageErrors } from "../performance/common.ts";
import type { Dict } from "../performance/common.ts";

export const DEPLOY_RESULT_FILE = "deploy-result.json";
export const RESTORE_RESULT_FILE = "restore-result.json";

const NOT_RUN = "not run";

function cell(value: unknown): string {
  return String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
}

export function renderSummary(sha: string, deploy: Dict | null, restore: Dict | null): string {
  const deployText = deploy ? `${deploy.result}${deploy.message ? ` (${cell(deploy.message)})` : ""}` : NOT_RUN;
  const lines = [
    "## Backend deploy",
    "",
    `- sha: \`${sha}\``,
    `- deploy: ${deployText}`,
    `- restore: ${restore ? restore.result : NOT_RUN}`,
  ];
  if (deploy || restore) {
    lines.push("", "| service | deploy | revision | restore |", "| --- | --- | --- | --- |");
    for (const role of ["worker", "api"]) {
      const deployed = deploy?.services?.[role];
      const restored = restore?.services?.[role];
      const detail = deployed?.message ? ` (${cell(deployed.message)})` : "";
      const restoreDetail = restored?.message ? ` (${cell(restored.message)})` : "";
      lines.push(
        `| ${role} | ${deployed ? `${deployed.result}${detail}` : NOT_RUN} | ${deployed?.revision ? `\`${deployed.revision}\`` : "-"} | ${restored ? `${restored.result}${restoreDetail}` : NOT_RUN} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function main(argv: string[], env: Record<string, string | undefined>): Promise<number> {
  const args = parseCli(argv, { sha: requiredString, "work-dir": requiredString });
  const read = (name: string): Dict | null => {
    const path = join(args["work-dir"], name);
    return existsSync(path) ? readJson(path) : null;
  };
  const text = renderSummary(args.sha, read(DEPLOY_RESULT_FILE), read(RESTORE_RESULT_FILE));
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  }
  console.log(text);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await withUsageErrors(() => main(process.argv.slice(2), process.env));
  } catch (exc) {
    process.stderr.write(`ERROR: ${describeError(exc)}\n`);
    process.exitCode = 1;
  }
}
