import type { Config } from "../config.js";
import { AcpBackend } from "./acp.js";
import { ApiV3Backend } from "./api-v3.js";
import type { Backend } from "./types.js";

export function createBackend(cfg: Config, env: NodeJS.ProcessEnv = process.env): Backend {
  if (cfg.backend === "api") return new ApiV3Backend(() => env.DEVIN_API_KEY);
  return new AcpBackend(cfg);
}
