import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Mode = "cloud" | "local";

export interface Config {
  /** "acp" (default) or "api" (Devin API v3, needs DEVIN_API_KEY; not implemented in v0.1). */
  backend: "acp" | "api";
  /** Command used to start Devin; `acp` and the mode flags are appended. */
  devin_command: string[];
  /** Default ACU cap for new sessions (null: no cap sent). */
  acu_cap: number | null;
  /** When false, permission requests from the agent are always rejected. */
  bypass_approval: boolean;
  branch_prefix: string;
  default_model: string | null;
  poll_interval_seconds: number;
  wait_default_seconds: number;
  wait_max_seconds: number;
  request_timeout_seconds: number;
  reconnect: { max_attempts: number; max_seconds: number; initial_backoff_ms: number };
  /** Where run records, result files (`sonuc.md`) and the local lock live. */
  state_dir: string;
  /** Extra rule lines appended to every task. */
  task_rules: string[];
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEVIN_SUBAGENT_STATE_DIR) return env.DEVIN_SUBAGENT_STATE_DIR;
  const base = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(base, "devin-subagent");
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEVIN_SUBAGENT_CONFIG) return env.DEVIN_SUBAGENT_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "devin-subagent", "config.json");
}

export function defaultConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    backend: "acp",
    devin_command: ["devin"],
    acu_cap: 10,
    bypass_approval: false,
    branch_prefix: "devin/",
    default_model: null,
    poll_interval_seconds: 15,
    wait_default_seconds: 600,
    wait_max_seconds: 3600,
    request_timeout_seconds: 120,
    reconnect: { max_attempts: 5, max_seconds: 300, initial_backoff_ms: 1000 },
    state_dir: defaultStateDir(env),
    task_rules: [],
  };
}

type PartialConfig = Partial<Omit<Config, "reconnect">> & { reconnect?: Partial<Config["reconnect"]> };

export function resolveConfig(overrides: PartialConfig = {}, env: NodeJS.ProcessEnv = process.env): Config {
  const base = defaultConfig(env);
  const cfg: Config = { ...base, ...overrides, reconnect: { ...base.reconnect, ...(overrides.reconnect ?? {}) } };
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: Config): void {
  const fail = (msg: string) => {
    throw new Error(`invalid devin-subagent config: ${msg}`);
  };
  if (cfg.backend !== "acp" && cfg.backend !== "api") fail('backend must be "acp" or "api"');
  if (!Array.isArray(cfg.devin_command) || !cfg.devin_command.length || cfg.devin_command.some((p) => typeof p !== "string"))
    fail("devin_command must be a non-empty array of strings");
  if (cfg.acu_cap !== null && !(typeof cfg.acu_cap === "number" && cfg.acu_cap > 0)) fail("acu_cap must be a positive number or null");
  if (typeof cfg.bypass_approval !== "boolean") fail("bypass_approval must be a boolean");
  if (typeof cfg.branch_prefix !== "string" || !cfg.branch_prefix) fail("branch_prefix must be a non-empty string");
  for (const key of ["poll_interval_seconds", "wait_default_seconds", "wait_max_seconds", "request_timeout_seconds"] as const) {
    if (!(typeof cfg[key] === "number" && cfg[key] > 0)) fail(`${key} must be a positive number`);
  }
  if (!(cfg.reconnect.max_attempts >= 0)) fail("reconnect.max_attempts must be >= 0");
  if (!(cfg.reconnect.max_seconds > 0)) fail("reconnect.max_seconds must be > 0");
  if (!Array.isArray(cfg.task_rules)) fail("task_rules must be an array of strings");
}

/** Reads the JSON config file (if any). Secrets are never read from or written to it. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const path = defaultConfigPath(env);
  let fileConfig: PartialConfig = {};
  try {
    fileConfig = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error(`cannot read config ${path}: ${(err as Error).message}`);
  }
  return resolveConfig(fileConfig, env);
}
