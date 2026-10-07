import { parse, YAMLParseError } from "yaml";
import type { CiRunner } from "../types.ts";

// `.inds/ci.yml` is a deliberately tiny DSL, not a GitHub Actions dialect:
//
//   runner: sandbox            # optional: sandbox | container (defaults to the repo setting)
//   on: [push, pull_request]   # or a map with optional branch filters
//   env: { NODE_ENV: test }    # optional, shared by every job
//   jobs:
//     test:
//       run:                   # shell commands, run in order with bash
//         - npm ci
//         - npm test
//       env: {}                # optional
//       secrets: [NPM_TOKEN]   # optional: repository secrets exposed to this job
//       artifacts: [dist/]     # optional: paths uploaded as a tarball
//       timeout: 20            # optional: minutes, 1-60
//
// Unknown keys are errors so nobody mistakes this for Actions compatibility.

export const CI_CONFIG_PATHS = [".inds/ci.yml", ".inds/ci.yaml"];
export type CiTrigger = "push" | "pull_request" | "manual";

export interface CiJobSpec {
  name: string;
  run: string[];
  env: Record<string, string>;
  secrets: string[];
  artifacts: string[];
  timeoutMinutes: number;
}

export interface CiConfig {
  runner: CiRunner | null;
  on: { push: { branches: string[] } | null; pull_request: { branches: string[] } | null };
  env: Record<string, string>;
  jobs: CiJobSpec[];
}

export type ParseResult = { ok: true; config: CiConfig } | { ok: false; error: string };

const MAX_JOBS = 10;
const MAX_STEPS = 50;
const MAX_COMMAND = 10_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
const RESERVED_ENV = /^(INDS_|CI$|HOME$|PATH$)/;

class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ConfigError(`${where}: unknown key '${key}' (allowed: ${allowed.join(", ")})`);
  }
}

function stringList(value: unknown, where: string, check?: (item: string) => boolean): string[] {
  if (value == null) return [];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && item.length > 0)) {
    throw new ConfigError(`${where} must be a string or a list of strings`);
  }
  if (check) {
    for (const item of list) if (!check(item)) throw new ConfigError(`${where}: invalid value '${item}'`);
  }
  return list;
}

function envMap(value: unknown, where: string): Record<string, string> {
  if (value == null) return {};
  if (!isRecord(value)) throw new ConfigError(`${where} must be a map of NAME: value`);
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!ENV_NAME.test(key)) throw new ConfigError(`${where}: invalid variable name '${key}'`);
    if (RESERVED_ENV.test(key)) throw new ConfigError(`${where}: '${key}' is set by the runner`);
    if (raw == null || typeof raw === "object") throw new ConfigError(`${where}.${key} must be a string, number or boolean`);
    out[key] = String(raw);
  }
  return out;
}

function trigger(value: unknown, where: string): { branches: string[] } {
  if (value == null) return { branches: [] };
  if (!isRecord(value)) throw new ConfigError(`${where} must be empty or a map with 'branches'`);
  onlyKeys(value, ["branches"], where);
  return { branches: stringList(value.branches, `${where}.branches`) };
}

function parseOn(value: unknown): CiConfig["on"] {
  const on: CiConfig["on"] = { push: null, pull_request: null };
  if (value == null) {
    on.push = { branches: [] };
    on.pull_request = { branches: [] };
    return on;
  }
  if (typeof value === "string" || Array.isArray(value)) {
    for (const event of stringList(value, "on")) {
      if (event !== "push" && event !== "pull_request") throw new ConfigError(`on: unknown event '${event}' (use push or pull_request)`);
      on[event] = { branches: [] };
    }
    return on;
  }
  if (!isRecord(value)) throw new ConfigError("on must be a list of events or a map");
  onlyKeys(value, ["push", "pull_request"], "on");
  if ("push" in value) on.push = trigger(value.push, "on.push");
  if ("pull_request" in value) on.pull_request = trigger(value.pull_request, "on.pull_request");
  return on;
}

function parseJob(name: string, value: unknown): CiJobSpec {
  const where = `jobs.${name}`;
  if (!NAME.test(name)) throw new ConfigError(`${where}: job names use letters, digits, '.', '_' or '-' (max 64)`);
  if (!isRecord(value)) throw new ConfigError(`${where} must be a map`);
  onlyKeys(value, ["run", "env", "secrets", "artifacts", "timeout"], where);
  const run = stringList(value.run, `${where}.run`);
  if (!run.length) throw new ConfigError(`${where}.run needs at least one command`);
  if (run.length > MAX_STEPS) throw new ConfigError(`${where}.run has more than ${MAX_STEPS} commands`);
  if (run.some((command) => command.length > MAX_COMMAND)) throw new ConfigError(`${where}.run: command too long`);

  const timeout = value.timeout ?? 20;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1 || timeout > 60) {
    throw new ConfigError(`${where}.timeout must be a whole number of minutes from 1 to 60`);
  }
  const artifacts = stringList(value.artifacts, `${where}.artifacts`, (path) =>
    !path.startsWith("/") && !path.split("/").includes("..") && !path.startsWith("-")
  );

  return {
    name,
    run,
    env: envMap(value.env, `${where}.env`),
    secrets: [...new Set(stringList(value.secrets, `${where}.secrets`, (secret) => SECRET_NAME.test(secret)))],
    artifacts,
    timeoutMinutes: timeout,
  };
}

export function parseCiConfig(source: string): ParseResult {
  try {
    if (source.length > 64 * 1024) throw new ConfigError("ci.yml is larger than 64 KiB");
    let document: unknown;
    try {
      document = parse(source, { maxAliasCount: 50, prettyErrors: true });
    } catch (error) {
      if (error instanceof YAMLParseError) throw new ConfigError(error.message);
      throw error;
    }
    if (!isRecord(document)) throw new ConfigError("ci.yml must be a map with a 'jobs' key");
    onlyKeys(document, ["runner", "on", "env", "jobs"], "ci.yml");

    const runner = document.runner ?? null;
    if (runner !== null && runner !== "sandbox" && runner !== "container") {
      throw new ConfigError("runner must be sandbox or container");
    }
    if (!isRecord(document.jobs) || !Object.keys(document.jobs).length) throw new ConfigError("jobs must define at least one job");
    const entries = Object.entries(document.jobs);
    if (entries.length > MAX_JOBS) throw new ConfigError(`at most ${MAX_JOBS} jobs are allowed`);

    return {
      ok: true,
      config: {
        runner,
        on: parseOn(document.on),
        env: envMap(document.env, "env"),
        jobs: entries.map(([name, job]) => parseJob(name, job)),
      },
    };
  } catch (error) {
    if (error instanceof ConfigError) return { ok: false, error: error.message };
    throw error;
  }
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Whether this config runs for an event. For push the branch is the pushed
 * branch; for pull_request it is the PR's base branch.
 */
export function shouldRun(config: CiConfig, event: CiTrigger, branch: string): boolean {
  if (event === "manual") return true;
  const filter = config.on[event];
  if (!filter) return false;
  return !filter.branches.length || filter.branches.some((pattern) => globToRegExp(pattern).test(branch));
}
