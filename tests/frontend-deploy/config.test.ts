import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { ConfigError, parseConfig, readConfig, validateConfig } from "../../scripts/frontend-deploy/config.ts";
import { CONFIG } from "./fakes.ts";

describe("frontend config", () => {
  it("reads the dev configuration of this repository", () => {
    assert.deepEqual(readConfig(resolve(import.meta.dirname, "../../deploy/frontend/dev.config.json")), CONFIG);
  });

  it("accepts demo mode with an empty API base URL", () => {
    assert.equal(validateConfig({ ...CONFIG, dataMode: "demo", apiBaseUrl: "" }).dataMode, "demo");
  });

  const invalid: [string, unknown][] = [
    ["not an object", ["api"]],
    ["a missing dataMode", { apiBaseUrl: "/api/v1", environment: "dev" }],
    ["an unknown dataMode", { ...CONFIG, dataMode: "mock" }],
    ["a missing apiBaseUrl", { dataMode: "api", environment: "dev" }],
    ["an empty apiBaseUrl in api mode", { ...CONFIG, apiBaseUrl: "" }],
    ["a non-string apiBaseUrl", { ...CONFIG, apiBaseUrl: 1 }],
    ["an empty environment", { ...CONFIG, environment: "" }],
    ["an extra key", { ...CONFIG, apiKey: "secret" }],
  ];
  for (const [name, value] of invalid) {
    it(`refuses ${name}`, () => {
      assert.throws(() => validateConfig(value), ConfigError);
    });
  }

  it("refuses text that is not JSON", () => {
    assert.throws(() => parseConfig("{"), ConfigError);
  });
});
