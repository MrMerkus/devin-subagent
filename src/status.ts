import type { SessionUpdate } from "./acp/client.js";
import type { Params } from "./acp/connection.js";

export type RunStatus = "queued" | "running" | "question" | "idle" | "done" | "error" | "stopped";

export const DONE_MARKER = "BİTTİ:";
export const QUESTION_MARKER = "SORU:";

export interface SessionMeta {
  statusEnum: string | null;
  sessionStatus: string | null;
  statusReason: string | null;
  currentActivity: unknown;
  pendingRequest: unknown;
  /** e.g. "Answer question" while Devin waits for an answer (seen with pendingRequest null). */
  userActionRequired: unknown;
  url: string | null;
  updatedAt: unknown;
  createdAt: unknown;
  maxAcuLimit: unknown;
}

const K = "cognition.ai/";

export function parseMeta(meta: Params): SessionMeta {
  const m = meta && typeof meta === "object" ? meta : {};
  const str = (v: unknown) => (typeof v === "string" ? v : v == null ? null : String(v));
  return {
    statusEnum: str(m[K + "statusEnum"]),
    sessionStatus: str(m[K + "sessionStatus"]),
    statusReason: str(m[K + "statusReason"]),
    currentActivity: m[K + "currentActivity"] ?? null,
    pendingRequest: m[K + "pendingRequest"] ?? null,
    userActionRequired: m[K + "userActionRequired"] === "" ? null : (m[K + "userActionRequired"] ?? null),
    url: str(m[K + "url"]),
    updatedAt: m[K + "sortUpdatedAt"] ?? null,
    createdAt: m[K + "createdAt"] ?? null,
    maxAcuLimit: m[K + "maxAcuLimit"] ?? null,
  };
}

/**
 * `currentActivity` from a live `session/update`: either `_meta["cognition.ai/currentActivity"]` or a
 * field of `_meta["cognition.ai/session"]` (an object or a JSON string). `undefined` when absent.
 */
export function activityFromUpdateMeta(meta: unknown): unknown {
  if (!meta || typeof meta !== "object") return undefined;
  const m = meta as Record<string, unknown>;
  if (K + "currentActivity" in m) return m[K + "currentActivity"] ?? null;
  let session = m[K + "session"];
  if (typeof session === "string") {
    try {
      session = JSON.parse(session);
    } catch {
      return undefined;
    }
  }
  if (!session || typeof session !== "object" || Array.isArray(session)) return undefined;
  const sm = session as Record<string, unknown>;
  for (const key of ["currentActivity", K + "currentActivity", "current_activity"]) {
    if (key in sm) return sm[key] ?? null;
  }
  return undefined;
}

function hasActivity(value: unknown): boolean {
  return value != null && value !== "";
}

/** A time as epoch ms from a number (ms or s) or a date string; null when it cannot be read. */
export function timeMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return timeMs(n);
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

export interface Transcript {
  lastAgentMessage: string | null;
  /** When the last agent message was created (`cognition.ai/createdAtMs` or `timestamp`), if known. */
  lastAgentAt: number | null;
  /** True when an agent message follows the last user message. */
  agentRepliedAfterLastUser: boolean;
  /** Number of user messages in the history (consecutive chunks of one event count once). */
  userMessages: number;
  events: number;
}

function eventIdOf(u: SessionUpdate): unknown {
  return u.update?._meta?.[K + "eventId"] ?? u.meta?.[K + "eventId"];
}

function createdAtOf(u: SessionUpdate): number | null {
  const m = u.update?._meta ?? u.meta;
  if (!m || typeof m !== "object") return null;
  const ms = m[K + "createdAtMs"];
  if (typeof ms === "number" && Number.isFinite(ms)) return ms;
  return timeMs(ms) ?? timeMs(m[K + "timestamp"]);
}

function textOf(content: Params): string {
  if (!content) return "";
  if (Array.isArray(content)) return content.map(textOf).join("");
  return content.type === "text" && typeof content.text === "string" ? content.text : "";
}

export function eventPage(updates: SessionUpdate[], after: number, limit: number) {
  const events = updates.slice(after, after + limit).map((u, i) => {
    const type = u.update?.sessionUpdate;
    const title = u.update?.title;
    const content = u.update?.content;
    const text = Array.isArray(content) ? "" : textOf(content);
    const summary = typeof title === "string" ? title : text;
    return {
      index: after + i + 1,
      type: typeof type === "string" ? type.slice(0, 80) : "unknown",
      timestamp: createdAtOf(u),
      summary: summary.slice(0, 240),
      truncated: summary.length > 240,
    };
  });
  return { events, next_after: after + events.length < updates.length ? after + events.length : null };
}

/**
 * The last agent message is the last `agent_message_chunk` in replay order.
 * Consecutive chunks with the same event id (or no event id) are one message.
 */
export function summarizeTranscript(updates: SessionUpdate[]): Transcript {
  let last: string | null = null;
  let lastAt: number | null = null;
  let current: string | null = null;
  let currentEventId: unknown = Symbol("none");
  let repliedAfterUser = false;
  let userMessages = 0;
  let userEventId: unknown = Symbol("none");
  let prevKind: unknown;
  for (const u of updates) {
    const kind = u.update?.sessionUpdate;
    if (kind === "agent_message_chunk") {
      const eventId = eventIdOf(u);
      const text = textOf(u.update.content);
      if (current !== null && eventId === currentEventId) {
        current += text;
      } else {
        current = text;
        currentEventId = eventId;
      }
      last = current;
      lastAt = createdAtOf(u) ?? lastAt;
      repliedAfterUser = true;
    } else if (kind === "user_message_chunk") {
      const eventId = eventIdOf(u);
      if (prevKind !== "user_message_chunk" || eventId !== userEventId || eventId === undefined) userMessages++;
      userEventId = eventId;
      current = null;
      currentEventId = Symbol("none");
      repliedAfterUser = false;
    } else if (kind === "agent_thought_chunk" || kind === "tool_call" || kind === "tool_call_update") {
      current = null;
      currentEventId = Symbol("none");
    }
    if (kind !== undefined) prevKind = kind;
  }
  return { lastAgentMessage: last, lastAgentAt: lastAt, agentRepliedAfterLastUser: repliedAfterUser, userMessages, events: updates.length };
}

export function markerOf(message: string | null): "done" | "question" | null {
  if (!message) return null;
  const first = message.replace(/^\s+/, "").replace(/^[*_#>\s]+/, "");
  if (first.startsWith(DONE_MARKER)) return "done";
  if (first.startsWith(QUESTION_MARKER)) return "question";
  return null;
}

/**
 * `statusEnum` values that mean "the turn is over" (observed: `finished`, and `blocked` right after a turn).
 * Any other value that is not explicitly an error or a stop is treated as running.
 */
const TURN_OVER_STATES = new Set(["finished", "blocked", "suspended", "completed", "idle", "waiting_for_user", "awaiting_input"]);
/** `sessionStatus` values that mean the session is not working (observed: `suspended`). */
const TURN_OVER_SESSION_STATES = new Set(["suspended", "finished", "completed"]);

/**
 * True when the `session/list` metadata explicitly says the turn is over: statusEnum finished/blocked
 * (blocked only without a pending request) or sessionStatus suspended/finished. This wins over a local
 * "prompt in flight" flag and over `currentActivity`: in cloud mode the `session/prompt` response can be
 * lost with the connection, and after a turn the listing still shows an activity such as
 * `finish_executing_actions`.
 */
export function listSaysTurnOver(meta: SessionMeta | null): boolean {
  if (!meta || meta.pendingRequest != null) return false;
  if (meta.userActionRequired != null) return true;
  const statusEnum = (meta.statusEnum ?? "").toLowerCase();
  const sessionStatus = (meta.sessionStatus ?? "").toLowerCase();
  return TURN_OVER_STATES.has(statusEnum) || TURN_OVER_SESSION_STATES.has(sessionStatus);
}
const ERROR_RE = /error|fail|crash/i;
const STOPPED_RE = /stopped|cancel|terminat|killed|aborted|expired/i;

export interface ClassifyInput {
  meta: SessionMeta | null;
  transcript?: Transcript;
  inFlight: boolean;
  stoppedByUs: boolean;
  turnEnded: boolean;
  stopReason?: string | null;
  turnError?: string | null;
  /**
   * Prompts this client has sent. While a prompt is in flight and the listing says the turn is over,
   * a history with fewer user messages means the listing is stale (the new prompt has not arrived yet).
   */
  promptsSent?: number;
  /** Current time (ms) from the service clock, and when the last prompt was sent by that clock. */
  now?: number;
  lastPromptAt?: number | null;
}

/**
 * How long after a prompt a history that does not show it yet may still be taken as stale.
 * After that it is classified as it is (e.g. a cloud history that omits a prompt never "catches up").
 */
export const STALE_HISTORY_BOUND_MS = 120_000;

export type Classification =
  | { status: RunStatus; reason?: string; reload?: boolean }
  | { status: "needs_transcript" };

export function classify(input: ClassifyInput): Classification {
  const { meta, transcript } = input;
  const statusEnum = meta?.statusEnum ?? "";
  if (input.stoppedByUs || input.stopReason === "cancelled") return { status: "stopped", reason: "stopped by client" };
  if (STOPPED_RE.test(statusEnum)) return { status: "stopped", reason: `session status ${statusEnum}` };
  if (input.turnError) return { status: "error", reason: input.turnError };
  if (ERROR_RE.test(statusEnum)) {
    return { status: "error", reason: `session status ${statusEnum}${meta?.statusReason ? ` (${meta.statusReason})` : ""}` };
  }
  if (meta && meta.pendingRequest != null) return { status: "question", reason: "pending request" };
  const turnOver = listSaysTurnOver(meta);
  if (!turnOver) {
    if (input.inFlight) return { status: "running" };
    if (meta && hasActivity(meta.currentActivity)) return { status: "running" };
    if (meta && statusEnum && !input.turnEnded) return { status: "running" };
  }
  if (!transcript) return { status: "needs_transcript" };
  const promptAt = input.lastPromptAt ?? null;
  const withinBound = promptAt == null || input.now == null || input.now - promptAt <= STALE_HISTORY_BOUND_MS;
  if (turnOver && input.inFlight && withinBound) {
    const updatedAt = timeMs(meta?.updatedAt);
    const listingNewer = updatedAt != null && promptAt != null && updatedAt > promptAt;
    if (
      !listingNewer &&
      transcript.userMessages > 0 &&
      input.promptsSent !== undefined &&
      transcript.userMessages < input.promptsSent
    ) {
      return { status: "running", reason: "the last prompt has not reached the session history yet", reload: true };
    }
  }
  // Never report a finished turn without its message: the history can lag behind the listing.
  const message = transcript.lastAgentMessage;
  if (!transcript.agentRepliedAfterLastUser || message == null || message.trim() === "") {
    return { status: "running", reason: "the turn looks over but the history has no final agent message yet", reload: true };
  }
  if (withinBound && promptAt != null && transcript.lastAgentAt != null && transcript.lastAgentAt < promptAt) {
    return { status: "running", reason: "the last agent message predates the last prompt", reload: true };
  }
  const marker = markerOf(message);
  if (marker === "done") return { status: "done" };
  if (marker === "question") return { status: "question", reason: "SORU marker" };
  if (meta?.userActionRequired != null) {
    return { status: "question", reason: `user action required: ${String(meta.userActionRequired)}` };
  }
  return { status: "idle" };
}
