import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setup, sleep } from "./helpers.mjs";

test("run: devin_run returns id, URL, model, branch and push permission in one response", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const r = await call("devin_run", runArgs("Fix the bug. SCENARIO:done", { model: "opus", acu_cap: 3, pre_command: "npm ci" }));
  assert.equal(r.error, undefined, r.error);
  assert.match(r.id, /^devin-[0-9a-z]+$/);
  assert.equal(r.url, `https://devin.example/sessions/${r.id.slice(6)}`);
  assert.equal(r.model, "opus");
  assert.equal(r.branch, "devin/test-branch");
  assert.match(r.push_permission, /only to your own branch `devin\/test-branch`, and only once, at the end/);
  assert.equal(r.status, "running");
  assert.equal(r.acu_cap, 3);
  assert.equal(r.max_acu_limit, 1);
  assert.equal(r.remote_check, "ok");
  const session = fake.state().sessions[r.id];
  assert.equal(session.model, "opus");
  const prompt = fake.calls("session/prompt")[0].params.prompt[0].text;
  assert.ok(prompt.startsWith("First run this command, before anything else:\n\n```sh\nnpm ci\n```"), prompt);
  assert.match(prompt, /Fix the bug/);
  assert.match(prompt, /Push only to your own branch `devin\/test-branch`, and only once, at the end/);
  assert.match(prompt, /first line of your last message must be `SORU:`.*or `BİTTİ:`/);
});

test("run: rejects a branch that does not match the prefix", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const r = await call("devin_run", runArgs("x", { branch: "feature/x" }));
  assert.match(r.error, /branch "feature\/x" is rejected: it must start with the prefix "devin\/"/);
  assert.equal(fake.calls("session/new").length, 0);
});

test("run: mandatory fields repo and branch are checked", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  assert.match((await call("devin_run", runArgs("x", { repo: "  " }))).error, /repo is required/);
  assert.match((await call("devin_run", runArgs("x", { branch: "" }))).error, /branch is required/);
  assert.match((await call("devin_run", runArgs("x", { branch: "devin/" }))).error, /rejected/);
  assert.match((await call("devin_run", { task: "x", mode: "cloud", repo: "a/b" })).error, /branch/);
  assert.equal(fake.calls("session/new").length, 0);
});

test("wait: running is returned on timeout with the current branch tip", async (t) => {
  const { call, runArgs, repo } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:hang"));
  const tip = repo.push("devin/test-branch");
  const r = await call("devin_wait", { id, seconds: 0.3 });
  assert.equal(r.status, "running");
  assert.equal(r.timed_out, true);
  assert.equal(r.branch_tip, tip);
  assert.ok(r.waited_seconds >= 0.3);
});

test("wait: an intermediate push does not count as done", async (t) => {
  const { call, runArgs, repo } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done DELAY:800"));
  const tip = repo.push("devin/test-branch");
  const r = await call("devin_wait", { id, seconds: 0.2 });
  assert.equal(r.status, "running");
  assert.equal(r.branch_tip, tip);
  const done = await call("devin_wait", { id, seconds: 10 });
  assert.equal(done.status, "done");
});

test("wait: question when the last message starts with SORU:", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:question"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "question");
  assert.equal(r.message, "SORU: Which database should I use, sqlite or postgres?");
  assert.equal(r.timed_out, false);
});

test("wait: question when the session has a pending request", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:pending"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "question");
  assert.deepEqual(r.pending_request, { kind: "approval", text: "Approve?" });
  assert.equal(r.message, "I need approval to continue.");
});

test("wait: idle when the turn finished without a marker (full text)", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:idle"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "idle");
  assert.equal(r.message, "I looked at the code; here is a summary without any marker.");
});

test("wait: done when the turn finished and the last message starts with BİTTİ:", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:multi"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.message, "BİTTİ: second message is the last one.");
  assert.deepEqual(r.violations, []);
  const again = await call("devin_wait", { id, seconds: 10 });
  assert.equal(again.status, "done");
  assert.ok(again.waited_seconds < 2);
});

test("wait: error when the session fails", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:error"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "error");
  assert.match(r.reason, /error \(crashed\)/);
});

test("wait: stopped after devin_stop", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:hang"));
  await call("devin_stop", { id });
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "stopped");
});

test("disconnect: the connection is re-established and the result still comes back", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done DELAY:300"));
  fake.crashOn("session/list");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.message, "BİTTİ: the task is complete.\nBranch pushed once at the end.");
  assert.ok(fake.state().spawns.length >= 2, "the agent process was restarted");
});

test("disconnect: error once the reconnect cap is exceeded", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:hang"));
  fake.kill(true);
  fake.crashOn("session/list");
  const started = Date.now();
  const r = await call("devin_wait", { id, seconds: 30 });
  assert.equal(r.status, "error");
  assert.match(r.reason, /could not reconnect \(3 reconnect attempts/);
  assert.ok(Date.now() - started < 10_000);
  assert.equal(fake.state().spawns.length, 4, "1 initial process + 3 failed reconnects");
});

test("status: reads the last message via session/load without sending a turn", async (t) => {
  const { call, runArgs, fake, connect } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done"));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "done");
  const prompts = fake.calls("session/prompt").length;
  const loads = fake.calls("session/load").length;
  // A fresh server instance (e.g. after a restart) reads the persisted run.
  const fresh = await connect();
  const r = await fresh.call("devin_status", { id });
  assert.equal(r.status, "done");
  assert.equal(r.message, "BİTTİ: the task is complete.\nBranch pushed once at the end.");
  assert.equal(r.branch, "devin/test-branch");
  assert.equal(fake.calls("session/prompt").length, prompts, "no turn was sent");
  assert.equal(fake.calls("session/load").length, loads + 1);
  assert.equal(fake.calls("session/cancel").length, 0);
});

test("message: continues the session with its own model", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id, model } = await call("devin_run", runArgs("SCENARIO:question", { model: "sonnet" }));
  assert.equal(model, "sonnet");
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "question");
  const setModelCalls = fake.calls("session/set_config_option").length;
  const m = await call("devin_message", { id, text: "Use postgres. SCENARIO:done" });
  assert.equal(m.sent, true);
  assert.equal(m.model, "sonnet");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(fake.calls("session/set_config_option").length, setModelCalls, "model unchanged");
  assert.equal(fake.state().sessions[id].model, "sonnet");
  const prompts = fake.calls("session/prompt");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].params.prompt[0].text, /^Use postgres\. SCENARIO:done/);
  assert.match(prompts[1].params.prompt[0].text, /`BİTTİ:`/);
});

test("message: works after a restart by loading the session first", async (t) => {
  const { call, runArgs, fake, connect } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:question"));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "question");
  const fresh = await connect();
  const m = await fresh.call("devin_message", { id, text: "go on SCENARIO:done" });
  assert.equal(m.error, undefined, m.error);
  assert.equal((await fresh.call("devin_wait", { id, seconds: 10 })).status, "done");
  assert.equal(fake.calls("session/prompt").length, 2);
});

test("stop: devin_stop cancels the current turn", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:hang"));
  const r = await call("devin_stop", { id });
  assert.deepEqual({ id: r.id, status: r.status }, { id, status: "stopped" });
  assert.equal(r.cancel_confirmed, true, "devin_stop returns after the agent ended the turn");
  const cancels = fake.calls("session/cancel");
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].sessionId, id);
  assert.equal(fake.state().sessions[id].turn, null);
});

test("list: devin_list returns sessions with a coarse status", async (t) => {
  const { call, runArgs } = await setup(t);
  const a = await call("devin_run", runArgs("SCENARIO:hang"));
  const b = await call("devin_run", runArgs("SCENARIO:done", { branch: "devin/other" }));
  await call("devin_wait", { id: b.id, seconds: 10 });
  const r = await call("devin_list", {});
  const list = Object.values(r).filter((x) => x && typeof x === "object" && "id" in x);
  const byId = Object.fromEntries(list.map((s) => [s.id, s]));
  assert.equal(byId[a.id].status, "running");
  assert.equal(byId[b.id].status, "turn_finished");
  assert.equal(byId[b.id].branch, "devin/other");
  assert.equal(byId[a.id].tracked, true);
});

test("violation: a push outside the prefix is reported as VIOLATION and not reverted", async (t) => {
  const { call, runArgs, repo } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done DELAY:300"));
  const mainSha = repo.push("main");
  const ownSha = repo.push("devin/test-branch");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0], /^VIOLATION: branch "main" outside the prefix "devin\/" was moved \w+ -> \w+ during the run \(possibly by another actor\)$/);
  assert.deepEqual(r.pushes.map((p) => p.branch), ["devin/test-branch"]);
  assert.equal(r.branch_tip, ownSha);
  assert.equal(repo.head("main"), mainSha, "the push was not reverted");
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(r.result_path, "utf8"), /VIOLATION: branch "main"/);
});

test("permission: agent requests are rejected by default and unknown methods get -32601", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:permission DELAY:300"));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "done");
  const s = fake.state();
  assert.deepEqual(s.permissionReplies, [{ outcome: { outcome: "selected", optionId: "reject-1" } }]);
  assert.deepEqual(s.otherReplies, [{ code: -32601, message: "not supported" }]);
});

test("result: the MCP writes sonuc.md with the last message verbatim", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id, result_path } = await call("devin_run", runArgs("SCENARIO:done"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.result_path, result_path);
  assert.match(result_path, /sonuc\.md$/);
  const { readFileSync } = await import("node:fs");
  const text = readFileSync(result_path, "utf8");
  assert.match(text, /- status: done/);
  assert.ok(text.includes("## Last message\n\nBİTTİ: the task is complete.\nBranch pushed once at the end.\n"));
});

test("local: runs are sequential (lock)", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const first = await call("devin_run", runArgs("SCENARIO:done DELAY:300", { mode: "local" }));
  assert.equal(first.error, undefined, first.error);
  assert.equal(first.mode, "local");
  const second = await call("devin_run", runArgs("SCENARIO:done", { mode: "local" }));
  assert.match(second.error, /another local Devin run is in progress/);
  const cloud = await call("devin_run", runArgs("SCENARIO:done"));
  assert.equal(cloud.error, undefined, "cloud runs are not locked");
  assert.equal((await call("devin_wait", { id: first.id, seconds: 10 })).status, "done");
  const third = await call("devin_run", runArgs("SCENARIO:done", { mode: "local" }));
  assert.equal(third.error, undefined, third.error);
  assert.ok(fake.state().spawns.some((s) => s.argv.join(" ").endsWith("acp --process-model in-process")));
  assert.ok(fake.state().spawns.some((s) => s.argv.join(" ").endsWith("acp --cloud")));
  await call("devin_wait", { id: third.id, seconds: 10 });
});

test("batch: three local runs queue; wait_all returns a question without stopping the next run", async (t) => {
  const { call, runArgs, fake, repo } = await setup(t);
  const { runs } = await call("devin_run_batch", {
    runs: ["SCENARIO:question", "SCENARIO:done DELAY:1800", "SCENARIO:done"].map((task, i) =>
      runArgs(task, { mode: "local", branch: `devin/batch-${i}`, title: `Batch ${i}`, tags: ["batch"], ...(i === 2 ? { base_branch: "main" } : {}) })),
  });
  assert.equal(new Set(runs.map((run) => run.id)).size, 3);
  assert.deepEqual(runs.map((run) => run.status), ["queued", "queued", "queued"]);
  const ids = runs.map((run) => run.id);
  const next = await call("devin_wait", { id: ids[1], seconds: 3 });
  assert.equal(next.status, "running");
  const first = await call("devin_wait_all", { ids, seconds: 5 });
  assert.deepEqual(first.sessions.map((s) => s.status), ["question", "running", "queued"]);
  assert.match(first.sessions[0].last_message, /^SORU:/);
  assert.equal(first.sessions[0].timed_out, false);
  const second = await call("devin_wait_all", { ids, seconds: 5 });
  assert.equal(second.sessions[1].status, "done");
  assert.match(second.sessions[1].last_message, /^BİTTİ:/);
  const third = await call("devin_wait_all", { ids: [ids[2]], seconds: 5 });
  assert.equal(third.sessions[0].status, "done");
  assert.equal(repo.head("devin/batch-2"), repo.head("main"));
  const again = await call("devin_wait_all", { ids: [ids[1]], seconds: 5 });
  assert.equal(again.sessions[0].status, "done");
  assert.equal(again.sessions[0].timed_out, false);
  assert.equal(fake.calls("session/cancel").length, 0);
  const filtered = await call("devin_list", { mode: "local", title: "batch 1", tags: ["batch"], limit: 1 });
  assert.equal(filtered[0].id, ids[1]);
  assert.deepEqual(filtered[0].tags, ["batch"]);
  const excluded = await call("devin_list", { mode: "local", tags: ["batch", "other"] });
  assert.equal(excluded[0], undefined);
});

test("batch: a queued answer resumes the question before the next unstarted run", async (t) => {
  const { call, runArgs, fake, stateFile } = await setup(t);
  const { runs } = await call("devin_run_batch", {
    runs: ["SCENARIO:question JOB:first", "SCENARIO:done HOLD:second JOB:second", "SCENARIO:done JOB:third"]
      .map((task) => runArgs(task, { mode: "local" })),
  });
  const [first, second, third] = runs.map((r) => r.id);
  assert.equal((await call("devin_wait_all", { ids: [first] })).sessions[0].status, "question");
  assert.equal((await call("devin_wait", { id: second, seconds: 2 })).status, "running");
  const reply = await call("devin_message", { id: first, text: "SCENARIO:done JOB:reply" });
  assert.equal(reply.status, "queued");
  assert.equal(reply.sent, false);
  assert.equal((await call("devin_status", { id: first })).status, "queued");
  assert.equal(fake.calls("session/prompt").length, 2);
  writeFileSync(`${stateFile}.release-second`, "");
  assert.equal((await call("devin_wait_all", { ids: [second] })).sessions[0].status, "done");
  assert.equal((await call("devin_wait_all", { ids: [first] })).sessions[0].status, "done");
  assert.equal((await call("devin_wait_all", { ids: [third] })).sessions[0].status, "done");
  const prompts = fake.calls("session/prompt");
  assert.deepEqual(prompts.map((p) => /JOB:(\w+)/.exec(p.params.prompt[0].text)[1]), ["first", "second", "reply", "third"]);
  assert.equal(prompts[0].sessionId, prompts[2].sessionId);
  assert.equal(fake.calls("session/cancel").length, 0);
});

test("batch: stopping a queued run never opens an ACP session", async (t) => {
  const { call, runArgs, fake, stateFile } = await setup(t);
  const { runs } = await call("devin_run_batch", {
    runs: ["SCENARIO:done HOLD:first", "SCENARIO:done", "SCENARIO:done"].map((task) => runArgs(task, { mode: "local" })),
  });
  const [first, second, third] = runs.map((r) => r.id);
  assert.equal((await call("devin_wait", { id: first, seconds: 2 })).status, "running");
  assert.equal((await call("devin_stop", { id: second })).status, "stopped");
  assert.equal((await call("devin_wait", { id: second })).status, "stopped");
  assert.equal((await call("devin_wait_all", { ids: [second] })).sessions[0].status, "stopped");
  assert.equal(fake.calls("session/new").length, 1);
  writeFileSync(`${stateFile}.release-first`, "");
  assert.equal((await call("devin_wait_all", { ids: [third] })).sessions[0].status, "done");
  assert.equal(fake.calls("session/new").length, 2);
  assert.equal(fake.calls("session/cancel").length, 0);
});

test("wait_all: repeated ids yield one report in first-occurrence order", async (t) => {
  const { call, runArgs } = await setup(t);
  const { runs } = await call("devin_run_batch", { runs: [runArgs("SCENARIO:hang"), runArgs("SCENARIO:hang")] });
  const [a, b] = runs.map((r) => r.id);
  const { sessions } = await call("devin_wait_all", { ids: [b, a, b, a], seconds: 0 });
  assert.deepEqual(sessions.map((s) => s.id), [b, a]);
});

test("base_branch: creates a local work branch at the requested tip; missing base never starts ACP", async (t) => {
  const { call, runArgs, fake, repo } = await setup(t);
  const start = (base_branch) => call("devin_run", runArgs("SCENARIO:done", {
    mode: "local", base_branch, branch: "devin/from-base",
  }));
  const base = repo.head("main");
  repo.push("ahead");
  assert.match((await start("missing")).error, /base_branch "missing".*no fetch/);
  assert.equal(fake.calls("session/new").length, 0);
  const run = await start("main");
  assert.equal(run.status, "running");
  assert.equal(repo.head("devin/from-base"), base);
  assert.equal((await call("devin_wait", { id: run.id })).status, "done");
});

test("events: replays bounded summaries with an exclusive offset", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs(`SCENARIO:done ${"x".repeat(500)}`));
  await call("devin_wait", { id });
  const first = await call("devin_events", { id, limit: 1 });
  assert.equal(first.events[0].index, 1);
  assert.equal(first.next_after, 1);
  const next = await call("devin_events", { id, after: first.next_after });
  assert.equal(next.events[0].index, 2);
  const prompt = next.events.find((e) => e.type === "user_message_chunk");
  assert.equal(prompt.summary.length, 240);
  assert.equal(prompt.truncated, true);
  assert.ok(next.events.some((e) => e.type === "agent_message_chunk" && e.summary.startsWith("BİTTİ:")));
  assert.equal(next.next_after, null);
});

test("wait_all: timeout leaves running sessions untouched", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { runs } = await call("devin_run_batch", { runs: [runArgs("SCENARIO:hang"), runArgs("SCENARIO:hang")] });
  const result = await call("devin_wait_all", { ids: runs.map((r) => r.id), seconds: 0.1 });
  assert.deepEqual(result.sessions.map((s) => [s.status, s.timed_out]), [["running", true], ["running", true]]);
  assert.equal(fake.calls("session/cancel").length, 0);
});

test("wait_all: reconnects after a dropped ACP connection", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done DELAY:300"));
  fake.crashOn("session/list");
  const { sessions } = await call("devin_wait_all", { ids: [id], seconds: 10 });
  assert.equal(sessions[0].status, "done");
  assert.match(sessions[0].last_message, /^BİTTİ:/);
  assert.ok(fake.state().spawns.length >= 2);
});

test("api backend: only an interface with not-implemented errors", async (t) => {
  const { call, runArgs, cfg, connect } = await setup(t);
  process.env.DEVIN_API_KEY = "test-placeholder";
  try {
    const api = await connect({ ...cfg, backend: "api" });
    const r = await api.call("devin_run", runArgs("x"));
    assert.match(r.error, /NotImplementedError: The Devin API v3 backend is not implemented/);
  } finally {
    delete process.env.DEVIN_API_KEY;
  }
  void call;
});


test("paths: works when the repo, state and agent paths contain non-ASCII characters", async (t) => {
  const { call, runArgs, root, repo } = await setup(t, { rootPrefix: "devin-subagent-çğışöü-İ-", copyFake: true });
  assert.match(root, /çğışöü-İ/);
  const { id, result_path } = await call("devin_run", runArgs("SCENARIO:done"));
  assert.ok(result_path.startsWith(root));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.remote_check, "ok");
  assert.match(readFileSync(r.result_path, "utf8"), /BİTTİ: the task is complete\./);
  assert.ok(repo.bare.startsWith(root));
});

async function assertRepoRejected(call, runArgs, fake, repo, pattern) {
  const r = await call("devin_run", runArgs("SCENARIO:done", { repo }));
  assert.ok(r.error, `expected ${JSON.stringify(repo)} to be rejected`);
  assert.match(r.error, /repo .* is rejected/);
  if (pattern) assert.match(r.error, pattern);
  assert.equal(fake.calls("session/new").length, 0, "no session was opened");
}

test("repo: a value starting with - is rejected (no git option injection)", async (t) => {
  const { call, runArgs, fake, root } = await setup(t);
  const marker = join(root, "pwned");
  for (const repo of [`--upload-pack=touch ${marker}`, "-c", "--help"]) {
    await assertRepoRejected(call, runArgs, fake, repo, /must not start with "-"/);
  }
  assert.equal(existsSync(marker), false, "no command was executed");
});

test("repo: transport-helper values such as ext:: and fd:: are rejected", async (t) => {
  const { call, runArgs, fake, root } = await setup(t);
  const marker = join(root, "pwned");
  for (const repo of [`ext::sh -c touch% ${marker}`, "fd::3", "testhelper::anything"]) {
    await assertRepoRejected(call, runArgs, fake, repo, /transport-helper/);
  }
  assert.equal(existsSync(marker), false, "no command was executed");
});

test("repo: URL schemes other than https:// and ssh:// are rejected", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  for (const repo of ["file:///tmp/x", "http://example.invalid/x.git", "git://example.invalid/x.git", "ftp://example.invalid/x"]) {
    await assertRepoRejected(call, runArgs, fake, repo, /only https:\/\/ and ssh:\/\//);
  }
});

test("repo: values that are not a URL, owner/name or an existing directory are rejected", async (t) => {
  const { call, runArgs, fake, root } = await setup(t);
  for (const repo of [join(root, "does-not-exist"), "host:path", "a b/c", "owner/name/extra", "git@-oProxyCommand=x:path"]) {
    await assertRepoRejected(call, runArgs, fake, repo);
  }
});

test("repo: an unsafe origin of a local directory is not contacted and remote_check is unavailable", async (t) => {
  const { call, runArgs, root } = await setup(t);
  const marker = join(root, "pwned");
  const dir = join(root, "evil");
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", `ext::sh -c touch% ${marker}`]);
  const r = await call("devin_run", runArgs("SCENARIO:done", { repo: dir }));
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.remote_check, "unavailable");
  assert.match(r.remote_check_error, /unsafe git remote/);
  const w = await call("devin_wait", { id: r.id, seconds: 10 });
  assert.equal(w.status, "done");
  assert.equal(w.violations, null);
  assert.equal(existsSync(marker), false, "no command was executed");
});

test("violation: remote_check unavailable is stated explicitly in the tool result and sonuc.md", async (t) => {
  const { call, runArgs, root } = await setup(t);
  const dir = join(root, "not-a-repo");
  mkdirSync(dir);
  const r = await call("devin_run", runArgs("SCENARIO:done", { repo: dir }));
  assert.equal(r.remote_check, "unavailable");
  assert.match(r.remote_check_note, /remote_check: unavailable/);
  const w = await call("devin_wait", { id: r.id, seconds: 10 });
  assert.equal(w.status, "done");
  assert.equal(w.remote_check, "unavailable");
  assert.match(w.remote_check_note, /VIOLATIONs were NOT checked/);
  assert.equal(w.violations, null);
  assert.equal(w.pushes, null);
  assert.match(readFileSync(w.result_path, "utf8"), /remote check: unavailable/);
  assert.match(readFileSync(w.result_path, "utf8"), /VIOLATIONs were NOT checked/);
});

test("violation: deletions and untouched branches outside the prefix are not VIOLATIONs", async (t) => {
  const { call, runArgs, repo } = await setup(t);
  repo.push("release");
  repo.push("feature/old");
  const { id } = await call("devin_run", runArgs("SCENARIO:done DELAY:300"));
  execFileSync("git", ["-C", repo.work, "push", "-q", "origin", "--delete", "feature/old"]);
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.deepEqual(r.violations, []);
});

test("devin missing: a spawn failure (ENOENT) fails fast with a clear error and is not retried", async (t) => {
  const { connect, cfg, runArgs, root } = await setup(t);
  const missing = { ...cfg, devin_command: [join(root, "no-such-devin")], reconnect: { max_attempts: 5, max_seconds: 60, initial_backoff_ms: 2000 } };
  const svc = await connect(missing);
  const started = Date.now();
  const r = await svc.call("devin_run", runArgs("SCENARIO:done"));
  assert.match(r.error, /devin CLI not found/);
  assert.ok(Date.now() - started < 1500, "no reconnect backoff happened");
  const l = await svc.call("devin_list", {});
  assert.match(l.error, /devin CLI not found/);
});

test("status: activity from session/update _meta cognition.ai/session is reported as running", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:activity DELAY:100000"));
  const r = await call("devin_wait", { id, seconds: 0.5 });
  assert.equal(r.status, "running");
  assert.equal(r.session_status, "finished");
  assert.equal(r.current_activity, "Running the test suite");
});

test("status: an unknown statusEnum and unknown fields are treated as running without crashing", async (t) => {
  const { call, runArgs, connect } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:unknown DELAY:100000"));
  const fresh = await connect();
  const r = await fresh.call("devin_status", { id });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.status, "running");
  assert.equal(r.session_status, "brand_new_state");
  const w = await fresh.call("devin_wait", { id, seconds: 0.3 });
  assert.equal(w.status, "running");
  assert.equal(w.timed_out, true);
});

test("state: concurrent processes saving runs.json do not lose records", async (t) => {
  const { root } = await setup(t);
  const stateDir = join(root, "shared-state");
  const script = `
    import { Service } from ${JSON.stringify(new URL("../dist/service.js", import.meta.url).href)};
    import { resolveConfig } from ${JSON.stringify(new URL("../dist/config.js", import.meta.url).href)};
    const cfg = resolveConfig({ state_dir: process.argv[1] });
    const svc = new Service(cfg, { onTurnEnd() {}, close() {} });
    for (let i = 0; i < 40; i++) svc.save({ id: "devin-p" + process.argv[2] + "x" + i, mode: "cloud" });
  `;
  const { spawn } = await import("node:child_process");
  const runs = [0, 1, 2, 3].map(
    (n) =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", script, stateDir, String(n)], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(err))));
      }),
  );
  await Promise.all(runs);
  const data = JSON.parse(readFileSync(join(stateDir, "runs.json"), "utf8"));
  assert.equal(Object.keys(data.runs).length, 160);
});

async function finishedWithoutPromptReply(t, final, extra = {}) {
  const env = await setup(t);
  const run = await env.call("devin_run", env.runArgs(`SCENARIO:done NOREPLY FINAL:${final}`, extra));
  assert.equal(run.error, undefined, run.error);
  return { ...env, id: run.id };
}

test("wait: done when the session/prompt response never arrives and the listing says finished/suspended", async (t) => {
  const { call, fake, id } = await finishedWithoutPromptReply(t, "suspended");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.session_status, "finished");
  assert.match(r.message, /^BİTTİ:/);
  assert.equal(fake.state().sessions[id].turn, null);
  assert.equal((await call("devin_status", { id })).status, "done", "the lost prompt no longer counts as in flight");
});

test("wait: done when the prompt response never arrives and the listing says blocked with finish_executing_actions", async (t) => {
  const { call, id } = await finishedWithoutPromptReply(t, "blocked-activity");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.equal(r.session_status, "blocked");
  assert.equal(r.current_activity, undefined);
  assert.match(r.message, /^BİTTİ:/);
});

test("result: in a finished state sonuc.md contains the last message exactly", async (t) => {
  const { call, id } = await finishedWithoutPromptReply(t, "suspended");
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  const expected = "BİTTİ: the task is complete.\nBranch pushed once at the end.";
  assert.equal(r.message, expected);
  const file = readFileSync(r.result_path, "utf8");
  assert.ok(file.includes(`## Last message\n\n${expected}\n`), file);
  assert.ok(!file.includes("(no message yet)"));
});

test("result: question and idle results also carry the last message in sonuc.md", async (t) => {
  const { call, runArgs } = await setup(t);
  for (const [scenario, status, text] of [
    ["question", "question", "SORU: Which database should I use, sqlite or postgres?"],
    ["idle", "idle", "I looked at the code; here is a summary without any marker."],
  ]) {
    const { id } = await call("devin_run", runArgs(`SCENARIO:${scenario}`));
    const r = await call("devin_wait", { id, seconds: 10 });
    assert.equal(r.status, status);
    assert.ok(readFileSync(r.result_path, "utf8").includes(`## Last message\n\n${text}\n`));
  }
});

test("local: the lock is released when the prompt response never arrives but the turn is over", async (t) => {
  const { call, runArgs, id } = await finishedWithoutPromptReply(t, "suspended", { mode: "local" });
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "done");
  const next = await call("devin_run", runArgs("SCENARIO:done", { mode: "local" }));
  assert.equal(next.error, undefined, next.error);
});

test("model: the requested model is passed to devin acp as --model and reported", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const r = await call("devin_run", runArgs("SCENARIO:done", { model: "sonnet" }));
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.model, "sonnet");
  assert.equal(r.model_note, undefined);
  assert.equal((await call("devin_wait", { id: r.id, seconds: 10 })).status, "done");
  const spawn = fake.state().spawns.find((s) => s.argv.includes("--model"));
  assert.ok(spawn.argv.join(" ").endsWith("acp --cloud --model sonnet"), spawn.argv.join(" "));
  const prompt = fake.calls("session/prompt")[0];
  assert.equal(prompt.pid, spawn.pid, "the prompt went to the --model process");
  assert.equal(fake.calls("session/set_config_option").length, 0);
});

test("model: an unknown model name is rejected with the list from devin models", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  for (const model of ["gpt-nope", "--help"]) {
    const r = await call("devin_run", runArgs("SCENARIO:done", { model }));
    assert.ok(r.error, model);
    assert.match(r.error, model === "--help" ? /invalid model name/ : /unknown model "gpt-nope"; `devin models` lists: swe, opus, sonnet/);
  }
  assert.equal(fake.calls("session/new").length, 0);
  assert.ok(!fake.state().spawns.some((s) => s.argv.includes("--model")));
});

test("model: a follow-up after a restart uses a process started with the session's --model", async (t) => {
  const { call, runArgs, fake, connect } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:question", { model: "opus" }));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "question");
  const fresh = await connect();
  const m = await fresh.call("devin_message", { id, text: "go on SCENARIO:done" });
  assert.equal(m.model, "opus");
  assert.equal((await fresh.call("devin_wait", { id, seconds: 10 })).status, "done");
  const pids = fake.calls("session/prompt").map((c) => c.pid);
  const spawns = fake.state().spawns;
  for (const pid of pids) assert.ok(spawns.find((s) => s.pid === pid).argv.join(" ").endsWith("--model opus"));
  assert.equal(new Set(pids).size, 2, "two different processes");
});

test("acu: acu_cap is reported as advisory when the server keeps its own maxAcuLimit", async (t) => {
  const { call, runArgs } = await setup(t);
  const r = await call("devin_run", runArgs("SCENARIO:done", { acu_cap: 10 }));
  assert.equal(r.acu_cap, 10);
  assert.equal(r.max_acu_limit, 1);
  assert.match(r.acu_cap_note, /advisory in ACP mode and was not applied: the session's own limit is maxAcuLimit 1/);
  const w = await call("devin_wait", { id: r.id, seconds: 10 });
  assert.equal(w.max_acu_limit, 1);
});

test("wait: a lagging history is reloaded until the final message arrives, never idle with an empty message", async (t) => {
  const { call, runArgs, fake } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done NOREPLY FINAL:blocked-activity LAGLOAD:2"));
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.equal(r.message, "BİTTİ: the task is complete.\nBranch pushed once at the end.");
  assert.ok(fake.calls("session/load").length >= 3, "the history was loaded again after the lagging loads");
  assert.ok(readFileSync(r.result_path, "utf8").includes(`## Last message\n\n${r.message}\n`));
});

test("wait: while the history lags, the window ends with running, not idle", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:done NOREPLY FINAL:blocked-activity LAGLOAD:1000"));
  const r = await call("devin_wait", { id, seconds: 1 });
  assert.equal(r.status, "running");
  assert.equal(r.timed_out, true);
  assert.match(r.reason, /no final agent message yet/);
});

test("question: userActionRequired is a question, also without a SORU: marker", async (t) => {
  const { call, runArgs } = await setup(t);
  for (const [scenario, text] of [
    ["idle", "I looked at the code; here is a summary without any marker."],
    ["question", "SORU: Which database should I use, sqlite or postgres?"],
  ]) {
    const { id } = await call("devin_run", runArgs(`SCENARIO:${scenario} NOREPLY FINAL:ask`));
    const r = await call("devin_wait", { id, seconds: 10 });
    assert.equal(r.status, "question", scenario);
    assert.equal(r.message, text);
    assert.equal(r.user_action_required, "Answer question");
    assert.equal(r.pending_request, undefined);
    assert.ok(readFileSync(r.result_path, "utf8").includes(`## Last message\n\n${text}\n`));
    assert.equal((await call("devin_status", { id })).status, "question");
  }
});

test("model: names from the grouped devin models output are accepted, header words are rejected", async (t) => {
  const { call, runArgs, stateFile } = await setup(t);
  writeFileSync(`${stateFile}.models`, MODELS_FIXTURE);
  for (const model of ["swe", "swe-2", "swe-2-high", "adaptive", "claude-opus-4.5"]) {
    const r = await call("devin_run", runArgs("SCENARIO:done", { model }));
    assert.equal(r.error, undefined, `${model}: ${r.error}`);
    assert.equal((await call("devin_wait", { id: r.id, seconds: 10 })).status, "done");
  }
  for (const model of ["Available", "aliases:", "families", "context"]) {
    const r = await call("devin_run", runArgs("SCENARIO:done", { model }));
    assert.match(r.error ?? "", /unknown model|invalid model name/, model);
  }
});

test("wait: a follow-up whose prompt the history omits is not running forever after the time bound", async (t) => {
  let offset = 0;
  const { call, runArgs, fake } = await setup(t, { now: () => Date.now() + offset });
  const { id } = await call("devin_run", runArgs("SCENARIO:question OMITPROMPT"));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "question");
  // By the service clock the prompt is newer than the listing's updatedAt, so the listing may be stale.
  offset = 10 * 60_000;
  await call("devin_message", { id, text: "go on SCENARIO:done NOREPLY FINAL:suspended" });
  let r;
  do r = await call("devin_status", { id });
  while (fake.state().sessions[id].turn !== null);
  r = await call("devin_status", { id });
  assert.equal(r.status, "running");
  assert.match(r.reason, /has not reached the session history|predates the last prompt/);
  const w = await call("devin_wait", { id, seconds: 0.3 });
  assert.deepEqual([w.status, w.timed_out], ["running", true]);
  offset += 121_000;
  const done = await call("devin_wait", { id, seconds: 10 });
  assert.equal(done.status, "done");
  assert.match(done.message, /^BİTTİ:/);
});

test("wait: a listing updated after the follow-up is not taken as stale when the history omits a prompt", async (t) => {
  const { call, runArgs } = await setup(t);
  const { id } = await call("devin_run", runArgs("SCENARIO:question OMITPROMPT"));
  assert.equal((await call("devin_wait", { id, seconds: 10 })).status, "question");
  await call("devin_message", { id, text: "go on SCENARIO:done NOREPLY FINAL:suspended" });
  const r = await call("devin_wait", { id, seconds: 10 });
  assert.equal(r.status, "done");
  assert.match(r.message, /^BİTTİ:/);
});

const MODELS_FIXTURE = `Available models (4 families)
Adaptive (adaptive)
  adaptive  [128k context]
SWE-2 (swe-2)
  swe-2-high  [256k context]
  swe-2-low  [256k context]
  aliases: swe
Claude Opus (claude-opus)
  claude-opus-4.5  [200k context]
  aliases: opus, opus-latest
GPT (gpt)
  gpt-5.1-codex  [400k context]
`;
