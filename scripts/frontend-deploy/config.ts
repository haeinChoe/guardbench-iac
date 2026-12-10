// The runtime configuration the site serves as /config.json. The source is
// deploy/frontend/<environment>.config.json. It is public: it never holds a secret, so any key
// outside the three below is refused. There are no defaults.

import { readFileSync } from "node:fs";

import { isObject } from "../performance/common.ts";

export interface FrontendConfig {
  dataMode: "api" | "demo";
  apiBaseUrl: string;
  environment: string;
}

const KEYS = ["dataMode", "apiBaseUrl", "environment"];

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function validateConfig(value: unknown): FrontendConfig {
  if (!isObject(value)) {
    throw new ConfigError("config must be a JSON object");
  }
  const unknown = Object.keys(value).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) {
    throw new ConfigError(`config has unknown keys: ${unknown.join(", ")}`);
  }
  const { dataMode, apiBaseUrl, environment } = value;
  if (dataMode !== "api" && dataMode !== "demo") {
    throw new ConfigError('config.dataMode must be "api" or "demo"');
  }
  if (typeof apiBaseUrl !== "string" || (dataMode === "api" && apiBaseUrl === "")) {
    throw new ConfigError("config.apiBaseUrl must be a string, and not empty when dataMode is api");
  }
  if (typeof environment !== "string" || environment === "") {
    throw new ConfigError("config.environment must be a non-empty string");
  }
  return { dataMode, apiBaseUrl, environment };
}

export function parseConfig(text: string): FrontendConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (exc) {
    throw new ConfigError(`config is not valid JSON: ${(exc as Error).message}`);
  }
  return validateConfig(value);
}

export function readConfig(path: string): FrontendConfig {
  return parseConfig(readFileSync(path, "utf-8"));
}
