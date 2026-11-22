#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createBackend } from "./backend/index.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { Service } from "./service.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const service = new Service(cfg, createBackend(cfg));
  const server = createServer(service, cfg);
  const shutdown = () => {
    setTimeout(() => process.exit(0), 2000).unref();
    void service.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  process.stderr.write(`devin-subagent: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
