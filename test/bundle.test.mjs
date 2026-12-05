import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { BUNDLE_PATH, bundle } from "../scripts/bundle.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PLUGIN_DIR = join(ROOT, "plugin");

test("committed plugin bundle matches src (run `npm run bundle` if this fails)", async () => {
  const committed = readFileSync(BUNDLE_PATH, "utf8");
  assert.ok(committed === (await bundle()), "plugin/server/index.js is stale vs. src; run `npm run bundle`");
});

test("plugin .mcp.json starts the bundled server from CLAUDE_PLUGIN_ROOT", () => {
  const mcp = JSON.parse(readFileSync(join(PLUGIN_DIR, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.devin, { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/server/index.js"] });
  const marketplace = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
  const entry = marketplace.plugins.find((p) => p.name === "devin-subagent");
  assert.equal(resolve(ROOT, entry.source), PLUGIN_DIR, "marketplace source is the directory that contains server/");
});

test("bundled server runs from a copy of the plugin directory without node_modules", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "devin-subagent-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pluginRoot = join(dir, "devin-subagent");
  cpSync(PLUGIN_DIR, pluginRoot, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(pluginRoot, "server", "index.js")],
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      DEVIN_SUBAGENT_STATE_DIR: join(dir, "state"),
      DEVIN_SUBAGENT_CONFIG: join(dir, "missing-config.json"),
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "bundle-test", version: "0.0.0" });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((x) => x.name).sort(),
    ["devin_events", "devin_list", "devin_message", "devin_run", "devin_run_batch", "devin_status", "devin_stop", "devin_wait", "devin_wait_all"],
  );
});
