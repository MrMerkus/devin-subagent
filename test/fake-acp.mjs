#!/usr/bin/env node
// A fake `devin acp` agent for tests: JSON-RPC 2.0, one JSON object per line on stdio.
// Usage: node fake-acp.mjs acp --cloud | acp --process-model in-process
// State is kept in the JSON file named by FAKE_ACP_STATE so sessions survive restarts
// (like cloud sessions survive a dropped connection).
// Control files written by tests: <state>.dead (refuse to start), <state>.crash-<method> (exit on that method once).
// Scenario keywords in a prompt: SCENARIO:<done|question|idle|pending|error|hang|multi|permission|activity|unknown>, DELAY:<ms>,
// NOREPLY (the session/prompt response never arrives, like a dropped cloud connection),
// FINAL:<suspended|blocked-activity|ask> (the listing after the turn, as observed in real traces),
// LAGLOAD:<n> (the next n session/load calls after the turn show its final message with empty text),
// OMITPROMPT (this prompt never shows up in the history, as a cloud history may omit it).
// <state>.models: printed by `models` instead of the default list.
// HOLD:<name> keeps an otherwise normal turn running until <state>.release-<name> exists.
// `fake-acp.mjs models` prints a model list like `devin models`; `acp ... --model <name>` sets the session model.
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const stateArg = process.argv.indexOf("--state");
const STATE = stateArg >= 0 ? process.argv[stateArg + 1] : process.env.FAKE_ACP_STATE;
if (!STATE) {
  process.stderr.write("FAKE_ACP_STATE is not set\n");
  process.exit(2);
}

function read() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
}
function write(state) {
  const tmp = `${STATE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE);
}
// Several fake processes may share the state file (restarts); serialize read-modify-write.
function withStateLock(fn) {
  const dir = `${STATE}.lock`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; ; i++) {
    try {
      mkdirSync(dir);
      break;
    } catch (err) {
      if (err.code !== "EEXIST" || i > 5000) throw err;
      Atomics.wait(pause, 0, 0, 1);
    }
  }
  try {
    return fn();
  } finally {
    rmdirSync(dir);
  }
}
function update(fn) {
  return withStateLock(() => updateUnlocked(fn));
}
function updateUnlocked(fn) {
  const s = read();
  s.sessions ??= {};
  s.calls ??= [];
  s.spawns ??= [];
  s.permissionReplies ??= [];
  s.counter ??= 0;
  const out = fn(s);
  write(s);
  return out;
}

update((s) => {
  s.spawns.push({ argv: process.argv.slice(2), pid: process.pid });
});
const MODEL_VALUES = ["swe", "opus", "sonnet"];
if (process.argv.includes("models") && !process.argv.includes("acp")) {
  if (existsSync(`${STATE}.models`)) {
    process.stdout.write(readFileSync(`${STATE}.models`, "utf8"));
    process.exit(0);
  }
  process.stdout.write(`Available models:\n${MODEL_VALUES.map((m, i) => `  ${i === 0 ? "* " : ""}${m}${i === 0 ? " (default)" : ""}`).join("\n")}\n`);
  process.exit(0);
}
const modelArg = process.argv.indexOf("--model");
const SPAWN_MODEL = modelArg >= 0 ? process.argv[modelArg + 1] : null;
if (SPAWN_MODEL && !MODEL_VALUES.includes(SPAWN_MODEL) && !existsSync(`${STATE}.models`)) {
  process.stderr.write(`fake agent: unknown model ${SPAWN_MODEL}\n`);
  process.exit(2);
}
if (existsSync(`${STATE}.dead`)) {
  process.stderr.write("fake agent: refusing to start (dead)\n");
  process.exit(1);
}

const MODE = process.argv.includes("--cloud") ? "cloud" : "local";
const loadedHere = new Set();
const promptRequests = new Map(); // sessionId -> request id awaiting the end of the turn
const clientRequests = new Map(); // our request id -> resolver
let nextOwnId = 1000;
let eventSeq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}
function now() {
  return Date.now();
}
function event(kind, fields, eventType) {
  eventSeq++;
  return {
    sessionUpdate: kind,
    ...fields,
    _meta: {
      "cognition.ai/eventId": `evt-${now()}-${process.pid}-${eventSeq}`,
      "cognition.ai/timestamp": new Date().toISOString(),
      "cognition.ai/createdAtMs": now(),
      "cognition.ai/eventType": eventType,
    },
  };
}
function configOptions(s) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: MODEL_VALUES.map((v) => ({ value: v, name: v.toUpperCase() })),
    },
  ];
}
function metaOf(s) {
  const running = s.statusEnum === "running";
  return {
    "cognition.ai/sessionStatus": s.turn ? "running" : "suspended",
    "cognition.ai/sessionLifecycle": running ? "active" : "idle",
    "cognition.ai/statusEnum": s.statusEnum,
    "cognition.ai/statusReason": s.statusReason ?? null,
    "cognition.ai/finishedOutcome": null,
    "cognition.ai/currentActivity": running ? { type: "working" } : null,
    "cognition.ai/pendingRequest": s.pendingRequest ?? null,
    "cognition.ai/url": `https://devin.example/sessions/${s.id.slice("devin-".length)}`,
    "cognition.ai/createdAt": s.createdAt,
    "cognition.ai/sortUpdatedAt": s.updatedAt,
    "cognition.ai/maxAcuLimit": s.acuLimit ?? null,
    "cognition.ai/isArchived": false,
    ...(s.extraMeta ?? {}),
    "cognition.ai/sessionOrigin": "acp",
    "cognition.ai/sessionTags": [],
  };
}

const OUTCOMES = {
  done: { statusEnum: "finished", messages: ["BİTTİ: the task is complete.\nBranch pushed once at the end."] },
  question: { statusEnum: "blocked", messages: ["SORU: Which database should I use, sqlite or postgres?"] },
  idle: { statusEnum: "blocked", messages: ["I looked at the code; here is a summary without any marker."] },
  pending: { statusEnum: "blocked", messages: ["I need approval to continue."], pendingRequest: { kind: "approval", text: "Approve?" } },
  error: { statusEnum: "error", statusReason: "crashed", messages: [] },
  multi: { statusEnum: "finished", messages: ["Working on it, first update.", "BİTTİ: second message is the last one."] },
  permission: { statusEnum: "finished", messages: ["BİTTİ: finished after the permission request."] },
};

// Listings observed after a finished turn.
const FINAL_META = {
  suspended: {
    "cognition.ai/sessionStatus": "suspended",
    "cognition.ai/finishedOutcome": "suspended",
    "cognition.ai/statusReason": "user_inactivity",
    "cognition.ai/currentActivity": null,
  },
  "blocked-activity": {
    "cognition.ai/statusEnum": "blocked",
    "cognition.ai/sessionStatus": "running",
    "cognition.ai/currentActivity": "finish_executing_actions",
    "cognition.ai/pendingRequest": null,
    "cognition.ai/waitingForResponse": false,
    "cognition.ai/userActionRequired": null,
  },
  ask: {
    "cognition.ai/statusEnum": "blocked",
    "cognition.ai/sessionStatus": "running",
    "cognition.ai/currentActivity": null,
    "cognition.ai/pendingRequest": null,
    "cognition.ai/waitingForResponse": true,
    "cognition.ai/userActionRequired": "Answer question",
  },
};

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// Finish turns whose time has come (works across restarts).
function advance() {
  // The process that accepted the prompt finishes it (and answers it); another one only takes over a dead owner's turn.
  const owned = (turn) => turn.owner === undefined || turn.owner === process.pid || !alive(turn.owner);
  const isDue = (x) => x.mode === MODE && x.turn && x.turn.scenario !== "hang" &&
    now() >= x.turn.finishAt && owned(x.turn) && (!x.turn.hold || existsSync(`${STATE}.release-${x.turn.hold}`));
  const due = Object.values(read().sessions ?? {}).some(isDue);
  if (!due) return;
  const finished = [];
  update((s) => {
    for (const sess of Object.values(s.sessions)) {
      if (!isDue(sess)) continue;
      const turn = sess.turn;
      const outcome = OUTCOMES[turn.scenario] ?? OUTCOMES.idle;
      sess.history.push(event("agent_thought_chunk", { content: { type: "text", text: "thinking" } }, "devin_thought"));
      sess.history.push(event("tool_call", { toolCallId: `tc-${eventSeq}`, kind: "execute", status: "completed", title: "run tests" }, "tool_call"));
      sess.finalFrom = sess.history.length;
      sess.lagLoads = turn.lagLoads ?? 0;
      for (const text of outcome.messages) {
        sess.history.push(event("agent_message_chunk", { content: { type: "text", text } }, "devin_message"));
      }
      sess.statusEnum = outcome.statusEnum;
      sess.statusReason = outcome.statusReason ?? null;
      sess.pendingRequest = outcome.pendingRequest ?? null;
      sess.extraMeta = FINAL_META[turn.final] ?? undefined;
      sess.updatedAt = now();
      sess.turn = null;
      if (!turn.noReply) finished.push(sess.id);
    }
  });
  for (const id of finished) endPrompt(id, "end_turn");
}
setInterval(advance, 20).unref();

function endPrompt(sessionId, stopReason) {
  const reqId = promptRequests.get(sessionId);
  if (reqId === undefined) return;
  promptRequests.delete(sessionId);
  send({ id: reqId, result: { stopReason } });
}

function call(method, params) {
  update((s) => {
    s.calls.push({ method, sessionId: params?.sessionId ?? null, params, pid: process.pid });
  });
}

function requestClient(method, params) {
  const id = nextOwnId++;
  send({ id, method, params });
  return new Promise((resolve) => clientRequests.set(id, resolve));
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === undefined) {
    const resolve = clientRequests.get(id);
    if (resolve) {
      clientRequests.delete(id);
      resolve(msg);
    }
    return;
  }
  // session/cancel is logged together with its effect, so a test never sees one without the other.
  if (method !== "session/cancel") call(method, params);
  const crashFile = `${STATE}.crash-${method.replace("/", "_")}`;
  if (existsSync(crashFile)) {
    unlinkSync(crashFile);
    process.exit(1);
  }

  const reply = (result) => id !== undefined && send({ id, result });
  const error = (code, message) => id !== undefined && send({ id, error: { code, message } });

  switch (method) {
    case "initialize": {
      const cloud = process.argv.includes("--cloud");
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: cloud ? { list: {} } : { list: {} } },
        authMethods: [],
        _meta: { "cognition.ai/connectionId": `conn-${process.pid}` },
      });
    }
    case "session/list": {
      advance();
      const s = read();
      const sessions = Object.values(s.sessions ?? {})
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((sess) => ({ sessionId: sess.id, cwd: sess.cwd, title: sess.title, _meta: metaOf(sess) }));
      return reply({ sessions });
    }
    case "session/load": {
      advance();
      const sess = update((s) => {
        const x = s.sessions?.[params?.sessionId];
        if (x?.lagLoads > 0) {
          x.lagLoads--;
          x.lagging = true;
        } else if (x) {
          x.lagging = false;
        }
        return x;
      });
      if (!sess) return error(-32002, "session not found");
      // A lagging history: the final message is there but its text has not arrived yet.
      const history = sess.lagging
        ? sess.history.map((u, i) =>
            i >= sess.finalFrom && u.sessionUpdate === "agent_message_chunk" ? { ...u, content: { type: "text", text: "" } } : u,
          )
        : sess.history;
      send({
        method: "session/update",
        params: { sessionId: sess.id, update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
      });
      for (const u of history) {
        send({ method: "session/update", params: { sessionId: sess.id, update: u, _meta: u._meta } });
      }
      loadedHere.add(sess.id);
      return reply({ _meta: metaOf(sess), configOptions: configOptions(sess) });
    }
    case "session/new": {
      const sess = update((s) => {
        s.counter++;
        const hex = (0xabc000 + s.counter).toString(16);
        const created = {
          id: `devin-fake${hex}`,
          cwd: params?.cwd,
          title: null,
          mode: MODE,
          model: SPAWN_MODEL ?? "swe",
          // Like the real server: a limit in _meta is not applied; sessions get the account default.
          acuLimit: 1.0,
          statusEnum: "blocked",
          statusReason: null,
          pendingRequest: null,
          createdAt: new Date().toISOString(),
          updatedAt: now(),
          history: [],
          turn: null,
        };
        s.sessions[created.id] = created;
        return created;
      });
      loadedHere.add(sess.id);
      return reply({ sessionId: sess.id, configOptions: configOptions(sess), _meta: metaOf(sess) });
    }
    case "session/set_config_option": {
      const sess = update((s) => {
        const x = s.sessions[params.sessionId];
        if (x && params.configId === "model") x.model = params.value;
        return x;
      });
      if (!sess) return error(-32002, "session not found");
      return reply({ configOptions: configOptions(sess) });
    }
    case "session/prompt": {
      const sid = params?.sessionId;
      if (!loadedHere.has(sid)) return error(-32002, "session not loaded in this connection");
      const text = (params.prompt ?? []).map((b) => b.text ?? "").join("");
      const scenario = /SCENARIO:(\w+)/.exec(text)?.[1] ?? "idle";
      const delay = Number(/DELAY:(\d+)/.exec(text)?.[1] ?? 150);
      update((s) => {
        const sess = s.sessions[sid];
        if (!/\bOMITPROMPT\b/.test(text)) {
          sess.history.push(event("user_message_chunk", { content: { type: "text", text } }, "user_message"));
        }
        // "activity": the listing looks finished while the turn runs (as in real traces); the activity
        // only arrives in live updates. "unknown": a status value and fields this client has never seen.
        sess.statusEnum = scenario === "activity" ? "finished" : scenario === "unknown" ? "brand_new_state" : "running";
        sess.extraMeta = scenario === "unknown" ? { "cognition.ai/somethingNew": { nested: [1, { deep: true }] }, "cognition.ai/statusReason": 42 } : undefined;
        sess.pendingRequest = null;
        sess.updatedAt = now();
        sess.turn = {
          scenario,
          hold: /HOLD:([\w-]+)/.exec(text)?.[1] ?? null,
          finishAt: now() + delay,
          owner: process.pid,
          noReply: /\bNOREPLY\b/.test(text),
          lagLoads: Number(/LAGLOAD:(\d+)/.exec(text)?.[1] ?? 0),
          final: /FINAL:([\w-]+)/.exec(text)?.[1] ?? null,
        };
        sess.title ??= text.slice(0, 40);
      });
      promptRequests.set(sid, id);
      if (scenario === "activity") {
        send({
          method: "session/update",
          params: {
            sessionId: sid,
            update: event("session_info_update", {}, "status_update"),
            _meta: { "cognition.ai/session": JSON.stringify({ sessionId: sid, currentActivity: "Running the test suite" }) },
          },
        });
      }
      if (scenario === "permission") {
        const answer = await requestClient("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "tc-perm", title: "push to main" },
          options: [
            { optionId: "allow-1", name: "Allow", kind: "allow_once" },
            { optionId: "reject-1", name: "Reject", kind: "reject_once" },
          ],
        });
        const other = await requestClient("fs/read_text_file", { sessionId: sid, path: "/etc/hostname" });
        update((s) => {
          s.permissionReplies.push(answer.result ?? answer.error);
          s.otherReplies = [...(s.otherReplies ?? []), other.error ?? other.result];
        });
      }
      return;
    }
    case "session/cancel": {
      update((s) => {
        s.calls.push({ method, sessionId: params?.sessionId ?? null, params, pid: process.pid });
        const sess = s.sessions[params?.sessionId];
        if (!sess) return;
        sess.turn = null;
        sess.statusEnum = "blocked";
        sess.updatedAt = now();
      });
      endPrompt(params?.sessionId, "cancelled");
      return;
    }
    default:
      return error(-32601, `method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  void handle(msg);
});
rl.on("close", () => process.exit(0));
