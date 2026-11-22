import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveConfig } from "../dist/config.js";
import { createBackend } from "../dist/backend/index.js";
import { createServer } from "../dist/server.js";
import { Service } from "../dist/service.js";

export const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-acp.mjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { sleep };

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

/** A bare "remote" repository plus a work clone that can push to it. */
export function makeRepo(root) {
  const bare = join(root, "remote.git");
  const work = join(root, "work");
  git(["init", "--bare", "-b", "main", bare]);
  git(["init", "-b", "main", work]);
  writeFileSync(join(work, "README"), "hello\n");
  git(["add", "README"], work);
  git(["commit", "-m", "init"], work);
  git(["remote", "add", "origin", bare], work);
  git(["push", "origin", "main"], work);
  const push = (branch, content = String(Math.random())) => {
    writeFileSync(join(work, "README"), content);
    git(["commit", "-am", `change ${branch}`], work);
    git(["push", "origin", `HEAD:refs/heads/${branch}`], work);
    return git(["rev-parse", "HEAD"], work);
  };
  const head = (branch) => git(["rev-parse", `refs/heads/${branch}`], bare);
  return { bare, work, push, head };
}

export async function setup(t, overrides = {}) {
  const { rootPrefix = "devin-subagent-test-", copyFake = false, now, ...configOverrides } = overrides;
  const root = mkdtempSync(join(tmpdir(), rootPrefix));
  const stateFile = join(root, "fake-state.json");
  let fakeScript = FAKE;
  if (copyFake) {
    mkdirSync(join(root, "bin"));
    fakeScript = join(root, "bin", "fake-acp.mjs");
    copyFileSync(FAKE, fakeScript);
  }
  const cfg = resolveConfig({
    devin_command: [process.execPath, fakeScript, "--state", stateFile],
    state_dir: join(root, "state"),
    poll_interval_seconds: 0.05,
    wait_default_seconds: 10,
    request_timeout_seconds: 10,
    reconnect: { max_attempts: 3, max_seconds: 5, initial_backoff_ms: 20 },
    ...configOverrides,
  });
  const repo = makeRepo(root);
  const services = [];
  const clients = [];

  async function connect(serviceCfg = cfg) {
    const service = new Service(serviceCfg, createBackend(serviceCfg), { cwd: root, now });
    const server = createServer(service, serviceCfg);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientTransport);
    services.push(service);
    clients.push(client);
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      const texts = r.content.map((c) => c.text);
      if (r.isError) return { error: texts.join("\n") };
      return { ...JSON.parse(texts[0]), message: texts[1] ?? null };
    };
    return { service, client, call };
  }

  const fake = {
    state: () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {}),
    calls: (method) => (fake.state().calls ?? []).filter((c) => !method || c.method === method),
    crashOn: (method) => writeFileSync(`${stateFile}.crash-${method.replace("/", "_")}`, ""),
    kill: (dead = true) => (dead ? writeFileSync(`${stateFile}.dead`, "") : rmSync(`${stateFile}.dead`, { force: true })),
  };

  t.after(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    for (const s of services) await s.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { call } = await connect();
  const runArgs = (task, extra = {}) => ({ task, mode: "cloud", repo: repo.bare, branch: "devin/test-branch", ...extra });
  return { root, cfg, repo, fake, call, connect, runArgs, stateFile };
}
