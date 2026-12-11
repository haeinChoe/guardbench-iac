// The runtime configuration the site serves as /config.json. The source is
// deploy/frontend/<environment>.config.json. It is public: it never holds a secret, so any key
// outside the four below is refused. There are no defaults.

import { readFileSync } from "node:fs";

import { isObject } from "../performance/common.ts";

export type DataMode = "api" | "demo";

export interface FrontendConfig {
  /** The mode the site starts in. */
  dataMode: DataMode;
  /** The modes a user may switch between; always includes dataMode. */
  allowedModes: DataMode[];
  apiBaseUrl: string;
  environment: string;
}

const KEYS = ["dataMode", "allowedModes", "apiBaseUrl", "environment"];

export class ConfigError extends Error {
  override name = "ConfigError";
}

function isDataMode(value: unknown): value is DataMode {
  return value === "api" || value === "demo";
}

export function validateConfig(value: unknown): FrontendConfig {
  if (!isObject(value)) {
    throw new ConfigError("config must be a JSON object");
  }
  const unknown = Object.keys(value).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0) {
    throw new ConfigError(`config has unknown keys: ${unknown.join(", ")}`);
  }
  const { dataMode, allowedModes, apiBaseUrl, environment } = value;
  if (!isDataMode(dataMode)) {
    throw new ConfigError('config.dataMode must be "api" or "demo"');
  }
  if (!Array.isArray(allowedModes) || allowedModes.length === 0 || !allowedModes.every(isDataMode)) {
    throw new ConfigError('config.allowedModes must be a non-empty array of "api" and "demo"');
  }
  if (new Set(allowedModes).size !== allowedModes.length) {
    throw new ConfigError("config.allowedModes must not repeat a mode");
  }
  if (!allowedModes.includes(dataMode)) {
    throw new ConfigError("config.allowedModes must include config.dataMode");
  }
  if (typeof apiBaseUrl !== "string" || (allowedModes.includes("api") && apiBaseUrl === "")) {
    throw new ConfigError("config.apiBaseUrl must be a string, and not empty when allowedModes includes api");
  }
  if (typeof environment !== "string" || environment === "") {
    throw new ConfigError("config.environment must be a non-empty string");
  }
  return { dataMode, allowedModes, apiBaseUrl, environment };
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
