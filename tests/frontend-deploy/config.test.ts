import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import { ConfigError, parseConfig, readConfig, validateConfig } from "../../scripts/frontend-deploy/config.ts";
import type { FrontendConfig } from "../../scripts/frontend-deploy/config.ts";
import { CONFIG } from "./fakes.ts";

describe("frontend config", () => {
  it("reads the dev configuration of this repository", () => {
    assert.deepEqual(readConfig(resolve(import.meta.dirname, "../../deploy/frontend/dev.config.json")), CONFIG);
  });

  const accepted: [string, FrontendConfig][] = [
    ["only api allowed", { ...CONFIG, allowedModes: ["api"] }],
    ["only demo allowed, with an empty API base URL", { ...CONFIG, dataMode: "demo", allowedModes: ["demo"], apiBaseUrl: "" }],
    ["demo as the default of both modes", { ...CONFIG, dataMode: "demo" }],
  ];
  for (const [name, value] of accepted) {
    it(`accepts ${name}`, () => {
      assert.deepEqual(validateConfig(value), value);
    });
  }

  const without = (key: keyof FrontendConfig) => {
    const { [key]: _, ...rest } = CONFIG;
    return rest;
  };

  // The message names the rule, so that a case cannot pass by breaking a different one.
  const invalid: [string, unknown, RegExp][] = [
    ["not an object", ["api"], /must be a JSON object/],
    ["a missing dataMode", without("dataMode"), /config\.dataMode must be/],
    ["an unknown dataMode", { ...CONFIG, dataMode: "mock" }, /config\.dataMode must be/],
    ["a missing allowedModes", without("allowedModes"), /non-empty array/],
    ["an allowedModes that is not an array", { ...CONFIG, allowedModes: "api" }, /non-empty array/],
    ["an empty allowedModes", { ...CONFIG, allowedModes: [] }, /non-empty array/],
    ["an unknown mode in allowedModes", { ...CONFIG, allowedModes: ["api", "mock"] }, /non-empty array/],
    ["a repeated mode in allowedModes", { ...CONFIG, allowedModes: ["api", "api"] }, /must not repeat/],
    ["an allowedModes without dataMode", { ...CONFIG, allowedModes: ["demo"] }, /must include config\.dataMode/],
    ["a missing apiBaseUrl", without("apiBaseUrl"), /config\.apiBaseUrl/],
    ["an empty apiBaseUrl in api mode", { ...CONFIG, apiBaseUrl: "" }, /config\.apiBaseUrl/],
    ["an empty apiBaseUrl when api is only allowed", { ...CONFIG, dataMode: "demo", apiBaseUrl: "" }, /config\.apiBaseUrl/],
    ["a non-string apiBaseUrl", { ...CONFIG, apiBaseUrl: 1 }, /config\.apiBaseUrl/],
    ["an empty environment", { ...CONFIG, environment: "" }, /config\.environment/],
    ["an extra key", { ...CONFIG, apiKey: "secret" }, /unknown keys: apiKey/],
  ];
  for (const [name, value, message] of invalid) {
    it(`refuses ${name}`, () => {
      assert.throws(() => validateConfig(value), { name: "ConfigError", message });
    });
  }

  it("refuses text that is not JSON", () => {
    assert.throws(() => parseConfig("{"), ConfigError);
  });
});
