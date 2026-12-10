// The six checks of ADR 0002 against the public address, right after a deploy. /api/* is not
// checked: it depends on the Backend.

import { isDeepStrictEqual } from "node:util";

import {
  check,
  describeError,
  FAIL,
  overall,
  parseCli,
  PASS,
  readJson,
  requiredString,
  sleep,
  writeJson,
} from "../performance/common.ts";
import type { Check } from "../performance/common.ts";
import { CONFIG_KEY, INDEX_KEY, readTargetsFile, runDeployScript, VERSION_KEY } from "./common.ts";
import type { Deps } from "./common.ts";
import { parseConfig, readConfig } from "./config.ts";
import type { FrontendConfig } from "./config.ts";

/** version.json is retried while the new version spreads. */
export const VERSION_ATTEMPTS = 10;
export const VERSION_RETRY_SECONDS = 6;
const REQUEST_TIMEOUT_MS = 10_000;
/** A client-side route: no extension, so the site must answer it with index.html. */
export const SPA_ROUTE = "/smoke-check/client-route";

export interface Expected {
  sha: string;
  buildHash: string;
  config: FrontendConfig;
}

export interface SmokeOptions {
  fetcher?: (url: string) => Promise<Response>;
  versionAttempts?: number;
  retrySeconds?: number;
}

export interface SmokeResult {
  status: string;
  checks: Check[];
}

interface Page {
  status: number;
  contentType: string;
  cacheControl: string;
  body: string;
}

/** Same-origin paths that `<script src>` and `<link href>` of a document point to. */
export function referencedPaths(html: string, base: string): { scripts: string[]; all: string[] } {
  const origin = new URL(base).origin;
  const scripts: string[] = [];
  const all: string[] = [];
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const [tag, name] of withoutComments.matchAll(/<(script|link)\b[^>]*>/gi)) {
    if (/\srel\s*=\s*["'](preconnect|dns-prefetch)["']/i.test(tag)) {
      continue;
    }
    const isScript = name.toLowerCase() === "script";
    const value = (isScript ? /\ssrc\s*=\s*["']([^"']+)["']/i : /\shref\s*=\s*["']([^"']+)["']/i).exec(tag)?.[1];
    if (value === undefined) {
      continue;
    }
    const url = new URL(value, `${origin}/`);
    if (url.origin !== origin) {
      continue;
    }
    all.push(url.pathname);
    if (isScript) {
      scripts.push(url.pathname);
    }
  }
  return { scripts, all: [...new Set(all)] };
}

function verdict(name: string, problems: string[]): Check {
  return problems.length === 0 ? check(name, PASS) : check(name, FAIL, null, null, problems.join("; "));
}

export async function smoke(base: string, expected: Expected, options: SmokeOptions = {}): Promise<SmokeResult> {
  const {
    fetcher = (url: string) => fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
    versionAttempts = VERSION_ATTEMPTS,
    retrySeconds = VERSION_RETRY_SECONDS,
  } = options;
  const pages = new Map<string, Promise<Page>>();
  const request = async (path: string): Promise<Page> => {
    const response = await fetcher(new URL(path, base).href);
    return {
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      cacheControl: response.headers.get("cache-control") ?? "",
      body: await response.text(),
    };
  };
  const get = (path: string): Promise<Page> => {
    let page = pages.get(path);
    if (page === undefined) {
      page = request(path);
      pages.set(path, page);
    }
    return page;
  };
  const guarded = async (name: string, problems: () => Promise<string[]>): Promise<Check> => {
    try {
      return verdict(name, await problems());
    } catch (exc) {
      return check(name, FAIL, null, null, describeError(exc));
    }
  };

  // First, so that the other checks look at the site after the new version has arrived.
  const version = await guarded("version", async () => {
    let problem = "";
    for (let attempt = 1; attempt <= versionAttempts; attempt += 1) {
      try {
        const page = await request(`/${VERSION_KEY}`);
        if (page.status !== 200) {
          problem = `/${VERSION_KEY} returned ${page.status}`;
        } else {
          const served = JSON.parse(page.body);
          if (served.sha === expected.sha && served.buildHash === expected.buildHash) {
            pages.set(`/${VERSION_KEY}`, Promise.resolve(page));
            return [];
          }
          problem = `served sha ${served.sha} buildHash ${served.buildHash}`;
        }
      } catch (exc) {
        problem = describeError(exc);
      }
      if (attempt < versionAttempts) {
        await sleep(retrySeconds);
      }
    }
    return [`after ${versionAttempts} attempts: ${problem}`];
  });

  const references = async () => referencedPaths((await get("/")).body, base);

  const root = await guarded("root_document", async () => {
    const page = await get("/");
    if (page.status !== 200) {
      return [`/ returned ${page.status}`];
    }
    const { scripts } = await references();
    return scripts.some((path) => path.startsWith("/assets/")) ? [] : ["/ references no entry script under /assets/"];
  });

  const config = await guarded("config", async () => {
    const page = await get(`/${CONFIG_KEY}`);
    if (page.status !== 200) {
      return [`/${CONFIG_KEY} returned ${page.status}`];
    }
    const served = parseConfig(page.body);
    return isDeepStrictEqual(served, expected.config) ? [] : [`served ${JSON.stringify(served)}`];
  });

  const assets = await guarded("referenced_assets", async () => {
    const { all } = await references();
    if (all.length === 0) {
      return ["/ references no assets"];
    }
    const problems: string[] = [];
    for (const path of all) {
      const page = await get(path);
      if (page.status !== 200) {
        problems.push(`${path} returned ${page.status}`);
      } else if (page.contentType.startsWith("text/html")) {
        problems.push(`${path} returned an HTML page`);
      }
    }
    return problems;
  });

  const route = await guarded("spa_route", async () => {
    const page = await get(SPA_ROUTE);
    if (page.status !== 200) {
      return [`${SPA_ROUTE} returned ${page.status}`];
    }
    return page.body === (await get("/")).body ? [] : [`${SPA_ROUTE} did not return ${INDEX_KEY}`];
  });

  const caching = await guarded("cache_control", async () => {
    const problems: string[] = [];
    for (const path of ["/", `/${INDEX_KEY}`, `/${CONFIG_KEY}`, `/${VERSION_KEY}`]) {
      const { cacheControl } = await get(path);
      if (!cacheControl.includes("no-cache")) {
        problems.push(`${path} has Cache-Control '${cacheControl}', expected no-cache`);
      }
    }
    const hashed = (await references()).all.filter((path) => path.startsWith("/assets/"));
    if (hashed.length === 0) {
      problems.push("/ references nothing under /assets/");
    }
    for (const path of hashed) {
      const { cacheControl } = await get(path);
      if (!cacheControl.includes("immutable")) {
        problems.push(`${path} has Cache-Control '${cacheControl}', expected immutable`);
      }
    }
    return problems;
  });

  // In the order ADR 0002 lists them.
  const checks = [root, version, config, assets, route, caching];
  return { status: overall(checks), checks };
}

export async function main(argv: string[], deps: Deps): Promise<number> {
  const args = parseCli(argv, {
    targets: requiredString,
    build: requiredString,
    config: requiredString,
    output: requiredString,
  });
  const build = readJson(args.build);
  const result = await smoke(readTargetsFile(args.targets).url, {
    sha: build.sha,
    buildHash: build.buildHash,
    config: readConfig(args.config),
  });
  writeJson(args.output, result);
  for (const item of result.checks) {
    console.log(`${item.status} ${item.name} ${item.message}`.trimEnd());
  }
  return result.status === PASS ? 0 : 1;
}

if (import.meta.main) {
  await runDeployScript(main);
}
