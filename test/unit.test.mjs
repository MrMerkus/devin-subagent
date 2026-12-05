import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildTask, validateRunInput } from "../dist/rules.js";
import { activityFromUpdateMeta, classify, markerOf, parseMeta, summarizeTranscript } from "../dist/status.js";
import { repoProblem, violationsOf } from "../dist/git.js";
import { parseModelList } from "../dist/backend/models.js";
import { choosePermission } from "../dist/acp/client.js";
import { FAKE } from "./helpers.mjs";

test("rules: tasks get the push-once and SORU/BİTTİ rules", () => {
  const text = buildTask({ task: "Do it", repo: "o/r", branch: "devin/x", schema: { type: "object" } });
  assert.match(text, /^Do it\n\n---\nRules \(added by devin-subagent\):/);
  assert.match(text, /Push only to your own branch `devin\/x`, and only once, at the end of the work/);
  assert.match(text, /`SORU:`.*`BİTTİ:`/);
  assert.match(text, /"type": "object"/);
  assert.throws(() => validateRunInput({ task: "t", repo: "o/r", branch: "main" }, "devin/"), /must start with the prefix/);
  assert.throws(() => validateRunInput({ task: "t", repo: "o/r", branch: "devin/a..b" }, "devin/"), /not a valid git branch/);
});

test("status: transcript and marker parsing", () => {
  const ev = (kind, text, eventId) => ({ update: { sessionUpdate: kind, content: { type: "text", text }, _meta: { "cognition.ai/eventId": eventId } } });
  const t1 = summarizeTranscript([ev("user_message_chunk", "go", "1"), ev("agent_message_chunk", "BİTTİ: a", "2"), ev("agent_message_chunk", "b", "2")]);
  assert.equal(t1.lastAgentMessage, "BİTTİ: ab");
  assert.equal(t1.agentRepliedAfterLastUser, true);
  const t2 = summarizeTranscript([ev("agent_message_chunk", "BİTTİ: old", "1"), ev("user_message_chunk", "more", "2")]);
  assert.equal(t2.agentRepliedAfterLastUser, false);
  assert.equal(markerOf("  **SORU:** what?"), "question");
  assert.equal(markerOf("done BİTTİ:"), null);
  const meta = parseMeta({ "cognition.ai/statusEnum": "finished", "cognition.ai/pendingRequest": null, "cognition.ai/currentActivity": null });
  const base = { inFlight: false, stoppedByUs: false, turnEnded: false };
  assert.equal(classify({ ...base, meta }).status, "needs_transcript");
  assert.equal(classify({ ...base, meta, transcript: t2 }).status, "running", "an old BİTTİ: before the new prompt is not done");
  assert.equal(classify({ ...base, meta: parseMeta({ "cognition.ai/statusEnum": "something_new", "cognition.ai/pendingRequest": { x: 1 } }) }).status, "question");
});

test("permission: reject-kind option is chosen, cancelled when none", () => {
  const options = [{ optionId: "a", kind: "allow_once" }, { optionId: "r", kind: "reject_always" }];
  assert.deepEqual(choosePermission({ options }, false), { outcome: { outcome: "selected", optionId: "r" } });
  assert.deepEqual(choosePermission({ options: [{ optionId: "a", kind: "allow_once" }] }, false), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(choosePermission({ options }, true), { outcome: { outcome: "selected", optionId: "a" } });
});

test("stdio: the built server starts and lists the nine tools", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "devin-subagent-stdio-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, "config.json");
  writeFileSync(config, JSON.stringify({ devin_command: [process.execPath, FAKE, "--state", join(root, "fake.json")], state_dir: join(root, "state") }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: { ...process.env, DEVIN_SUBAGENT_CONFIG: config },
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), [
    "devin_events", "devin_list", "devin_message", "devin_run", "devin_run_batch", "devin_status", "devin_stop", "devin_wait", "devin_wait_all",
  ]);
  const list = await client.callTool({ name: "devin_list", arguments: {} });
  assert.equal(list.isError, undefined);
  assert.deepEqual(JSON.parse(list.content[0].text), []);
});

test("repo: https, ssh, user@host:path, owner/name and existing directories are accepted", () => {
  for (const repo of ["https://github.com/o/r.git", "ssh://git@example.com/o/r.git", "git@github.com:o/r.git", "owner/name", tmpdir()]) {
    assert.equal(repoProblem(repo), null, repo);
  }
});

test("repo: ssh hosts starting with \"-\" are rejected", () => {
  for (const repo of [
    "ssh://a@-oProxyCommand=x/y",
    "ssh://-oProxyCommand=x/y",
    "ssh://a@[-oProxyCommand=x]/y",
    "ssh://a@b@-oProxyCommand=x/y",
    "git@-oProxy:x",
    "a@b@-oProxy:x",
  ]) {
    assert.match(repoProblem(repo) ?? "", /ssh host must not start with "-"/, repo);
  }
});

test("repo: ssh URLs with ports, IPv6 hosts and hyphens inside the host are still accepted", () => {
  for (const repo of ["ssh://git@my-host.example.com:2222/o/r.git", "ssh://[::1]/o/r.git", "ssh://host/~user/r.git", "git@my-host:o/r.git"]) {
    assert.equal(repoProblem(repo), null, repo);
  }
});

test("violation: only branches outside the prefix that appeared or moved, labelled as possibly another actor", () => {
  const v = violationsOf(
    [
      { branch: "main", before: "a".repeat(40), after: "b".repeat(40) },
      { branch: "new", before: null, after: "c".repeat(40) },
      { branch: "gone", before: "d".repeat(40), after: null },
      { branch: "devin/x", before: null, after: "e".repeat(40) },
    ],
    "devin/",
  );
  assert.equal(v.length, 2);
  assert.ok(v.every((line) => line.startsWith("VIOLATION: ") && line.endsWith("(possibly by another actor)")));
});

test("status: unknown values are running unless finished, error or stopped are explicit", () => {
  const base = { inFlight: false, stoppedByUs: false, turnEnded: false };
  const meta = (extra) => ({ ...parseMeta({}), ...extra });
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "some_future_state" }) }).status, "running");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "[object Object]" }) }).status, "running");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "finished" }) }).status, "needs_transcript");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "error" }) }).status, "error");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "expired" }) }).status, "stopped");
  const done = summarizeTranscript([{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BİTTİ: ok" } } }]);
  // An explicit finished state wins over a leftover activity (real traces: "finish_executing_actions" after the turn).
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "finished", currentActivity: "Running tests" }), transcript: done }).status, "done");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "finished" }), transcript: done }).status, "done");
});

test("status: unknown fields and shapes never crash the parsers", () => {
  for (const m of [null, undefined, "x", 1, [], { "cognition.ai/statusEnum": { a: 1 }, "cognition.ai/url": 5, other: [1] }]) parseMeta(m);
  const t = summarizeTranscript([{ update: {} }, { update: { sessionUpdate: "agent_message_chunk", content: [1, null, { type: "image" }] } }, { update: { sessionUpdate: "x" } }]);
  assert.equal(t.lastAgentMessage, "");
  assert.equal(activityFromUpdateMeta({ "cognition.ai/session": JSON.stringify({ currentActivity: "Editing files" }) }), "Editing files");
  assert.equal(activityFromUpdateMeta({ "cognition.ai/session": { currentActivity: null } }), null);
  assert.equal(activityFromUpdateMeta({ "cognition.ai/currentActivity": "x" }), "x");
  assert.equal(activityFromUpdateMeta({ "cognition.ai/session": "not json" }), undefined);
  assert.equal(activityFromUpdateMeta({ "cognition.ai/session": 7 }), undefined);
  assert.equal(activityFromUpdateMeta(null), undefined);
});

test("status: an explicit turn-over listing wins over a prompt that is still in flight", () => {
  const base = { inFlight: true, stoppedByUs: false, turnEnded: false, promptsSent: 1 };
  const meta = (extra) => ({ ...parseMeta({}), ...extra });
  const done = summarizeTranscript([
    { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "task" }, _meta: { "cognition.ai/eventId": "u1" } } },
    { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BİTTİ: ok" } } },
  ]);
  assert.equal(done.userMessages, 1);
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "running", sessionStatus: "running" }), transcript: done }).status, "running");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "finished", sessionStatus: "suspended" }) }).status, "needs_transcript");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "finished", sessionStatus: "suspended" }), transcript: done }).status, "done");
  const blocked = meta({ statusEnum: "blocked", sessionStatus: "running", currentActivity: "finish_executing_actions" });
  assert.equal(classify({ ...base, meta: blocked, transcript: done }).status, "done");
  assert.equal(classify({ ...base, meta: { ...blocked, pendingRequest: { q: 1 } }, transcript: done }).status, "question");
  assert.equal(classify({ ...base, meta: meta({ statusEnum: "running", sessionStatus: "suspended" }), transcript: done }).status, "done");
  // A stale listing right after a follow-up: the new prompt is not in the history yet.
  assert.equal(classify({ ...base, promptsSent: 2, meta: meta({ statusEnum: "finished" }), transcript: done }).status, "running");
});

test("model: devin models output is parsed from text and JSON", () => {
  assert.deepEqual(parseModelList("Available models:\n  * swe (default)\n  opus\n  sonnet\n"), ["swe", "opus", "sonnet"]);
  assert.deepEqual(parseModelList("NAME        DESCRIPTION\nclaude-opus-4.5   Strong\n- gpt-5.1-codex  Fast\n"), ["claude-opus-4.5", "gpt-5.1-codex"]);
  assert.deepEqual(parseModelList('[{"id":"a1"},{"name":"b2"},"c3"]'), ["a1", "b2", "c3"]);
  assert.deepEqual(parseModelList('{"models":[{"modelId":"x"}]}'), ["x"]);
  assert.deepEqual(parseModelList("\x1b[1mopus\x1b[0m\n--evil\n"), ["opus"]);
});

test("repo: ssh hosts starting with \"_\" are accepted (valid URI reg-name, e.g. an ssh config alias)", () => {
  for (const repo of ["ssh://git@_alias/o/r.git", "ssh://_alias:2222/o/r.git", "git@_alias:o/r.git", "git@my_host:o/r.git"]) {
    assert.equal(repoProblem(repo), null, repo);
  }
});

test("model: grouped devin models output yields family ids, model ids and aliases", () => {
  const fixture = `Available models (55 families)
Adaptive (adaptive)
  adaptive  [...context]
SWE-2 (swe-2)
  swe-2-high  [...context]
  aliases: swe
Claude Sonnet (claude-sonnet)
  claude-sonnet-4.5  [200k context]
  claude-sonnet-4.5-thinking  [200k context]
  aliases: sonnet, sonnet-latest
GPT Codex (gpt-codex)
  gpt-5.1-codex  [400k context]
`;
  const names = parseModelList(fixture);
  assert.deepEqual(names, [
    "adaptive",
    "swe-2",
    "swe-2-high",
    "swe",
    "claude-sonnet",
    "claude-sonnet-4.5",
    "claude-sonnet-4.5-thinking",
    "sonnet",
    "sonnet-latest",
    "gpt-codex",
    "gpt-5.1-codex",
  ]);
  for (const word of ["Available", "aliases:", "aliases", "Adaptive", "SWE-2", "Claude", "GPT", "[...context]", "(adaptive)"]) {
    assert.ok(!names.includes(word), word);
  }
  assert.deepEqual(parseModelList("\x1b[1mAvailable models (1 families)\x1b[0m\nOne (one)\n  one-a  [x]\n"), ["one", "one-a"]);
});

test("status: a finished turn is never reported without its message, and stale-history checks are time-bounded", () => {
  const meta = (extra) => ({ ...parseMeta({}), ...extra });
  const ev = (kind, text, at, id) => ({
    update: { sessionUpdate: kind, content: { type: "text", text }, _meta: { "cognition.ai/eventId": id, "cognition.ai/createdAtMs": at } },
  });
  const over = meta({ statusEnum: "blocked", sessionStatus: "running", currentActivity: "finish_executing_actions" });
  const base = { inFlight: true, stoppedByUs: false, turnEnded: false, promptsSent: 1, now: 1700000010000, lastPromptAt: 1700000001000 };
  const empty = summarizeTranscript([ev("user_message_chunk", "task", 1700000001100, "u1"), ev("agent_message_chunk", "", 1700000002000, "a1")]);
  const none = summarizeTranscript([ev("user_message_chunk", "task", 1700000001100, "u1")]);
  for (const transcript of [empty, none]) {
    const c = classify({ ...base, meta: over, transcript });
    assert.equal(c.status, "running");
    assert.equal(c.reload, true);
  }
  assert.equal(classify({ ...base, inFlight: false, turnEnded: true, meta: null, transcript: none }).status, "running");
  // The last agent message is older than the last prompt (by createdAtMs): wait, but only within the bound.
  const old = summarizeTranscript([ev("agent_message_chunk", "SORU: old question?", 1700000000500, "a0")]);
  assert.equal(old.lastAgentAt, 1700000000500);
  assert.equal(classify({ ...base, meta: over, transcript: old }).status, "running");
  assert.equal(classify({ ...base, now: 1700000001000 + 120_001, meta: over, transcript: old }).status, "question");
  // A history that omits a prompt: stale only within the bound and while the listing is not newer than the prompt.
  const omitted = summarizeTranscript([ev("user_message_chunk", "follow-up", 1700000000900, "u2"), ev("agent_message_chunk", "BİTTİ: ok", 1700000005000, "a2")]);
  const two = { ...base, promptsSent: 2 };
  assert.equal(classify({ ...two, meta: { ...over, updatedAt: 1700000000900 }, transcript: omitted }).status, "running");
  assert.equal(classify({ ...two, now: 1700000001000 + 120_001, meta: { ...over, updatedAt: 1700000000900 }, transcript: omitted }).status, "done");
  assert.equal(classify({ ...two, meta: { ...over, updatedAt: 1700000006000 }, transcript: omitted }).status, "done");
  // userActionRequired: a question, with or without the marker; BİTTİ: still means done.
  const ask = meta({ statusEnum: "blocked", userActionRequired: "Answer question" });
  const say = (text) => summarizeTranscript([ev("user_message_chunk", "t", 1700000001100, "u"), ev("agent_message_chunk", text, 1700000002000, "a")]);
  assert.equal(classify({ ...base, meta: ask, transcript: say("Which one?") }).status, "question");
  assert.equal(classify({ ...base, meta: ask, transcript: say("SORU: Which one?") }).status, "question");
  assert.equal(classify({ ...base, meta: ask, transcript: say("BİTTİ: ok") }).status, "done");
  assert.equal(classify({ ...base, meta: ask }).status, "needs_transcript");
  assert.equal(parseMeta({ "cognition.ai/userActionRequired": "Answer question" }).userActionRequired, "Answer question");
});
