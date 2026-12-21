// The Step Summary of a Backend deploy.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { renderSummary } from "../../scripts/backend-deploy/summary.ts";

const SHA = "a".repeat(40);

describe("backend summary", () => {
  it("shows a successful deploy and that no restore ran", () => {
    const text = renderSummary(
      SHA,
      { result: "success", message: null, services: { worker: { result: "succeeded", revision: "td/worker:2" }, api: { result: "succeeded", revision: "td/app:2" } } },
      null,
    );
    for (const part of [SHA, "deploy: success", "restore: not run", "| worker | succeeded | `td/worker:2` | not run |"]) {
      assert.ok(text.includes(part), `${part} is missing from\n${text}`);
    }
  });

  it("shows the reason of a failed deploy and the restore result", () => {
    const text = renderSummary(
      SHA,
      { result: "failed", message: "the api deployment failed: a|b", services: { worker: { result: "succeeded", revision: "td/worker:2" }, api: { result: "failed", revision: "td/app:2", message: "stuck" } } },
      { result: "restored", services: { worker: { result: "succeeded" }, api: { result: "succeeded" } } },
    );
    for (const part of ["deploy: failed (the api deployment failed: a\\|b)", "restore: restored", "| api | failed (stuck) | `td/app:2` | succeeded |"]) {
      assert.ok(text.includes(part), `${part} is missing from\n${text}`);
    }
  });

  it("says that nothing ran when there are no result files", () => {
    assert.match(renderSummary(SHA, null, null), /deploy: not run\n- restore: not run/);
  });
});
