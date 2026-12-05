import type { Mode } from "../config.js";
import type { SessionUpdate } from "../acp/client.js";
import type { SessionMeta, Transcript } from "../status.js";

export interface SessionRef {
  id: string;
  mode: Mode;
  cwd: string;
  /** The model the `devin acp` process for this session was started with (`--model`), if any. */
  model?: string | null;
}

export interface CreateOptions {
  mode: Mode;
  cwd: string;
  model?: string | null;
  acuCap?: number | null;
}

export interface CreatedSession {
  id: string;
  url: string | null;
  /** The model the session reports, or the one passed with `--model`. */
  model: string | null;
  /** The model the agent process was started with (used again for follow-ups). */
  spawnModel: string | null;
  modelNote?: string;
  /** `cognition.ai/maxAcuLimit` reported by the server for the new session, if any. */
  maxAcuLimit: unknown;
}

export interface TurnState {
  inFlight: boolean;
  turnEnded: boolean;
  stopReason: string | null;
  error: string | null;
}

export interface Observation {
  /** null when the session was not found in the listing. */
  meta: SessionMeta | null;
  turn: TurnState;
}

export interface Loaded {
  meta: SessionMeta | null;
  transcript: Transcript;
  updates?: SessionUpdate[];
}

export interface SessionSummary {
  id: string;
  meta: SessionMeta;
  title: string | null;
}

export interface Backend {
  readonly name: string;
  create(options: CreateOptions): Promise<CreatedSession>;
  /** Sends a prompt; returns once it is sent (the turn continues in the background). */
  prompt(ref: SessionRef, text: string): Promise<void>;
  /** Cheap, read-only status (no history replay). */
  observe(ref: SessionRef): Promise<Observation>;
  /** Read-only history replay; never starts a turn. */
  load(ref: SessionRef): Promise<Loaded>;
  /**
   * Cancels the current turn. Resolves true once the agent confirmed the end of the turn, false when it did
   * not confirm within a short grace period, null when no turn was in flight in this process.
   */
  cancel(ref: SessionRef): Promise<boolean | null>;
  /** Forgets a prompt whose response will not come (the listing says the turn is over). */
  abandonTurn(sessionId: string): void;
  list(mode: Mode, limit: number): Promise<SessionSummary[]>;
  onTurnEnd(listener: (sessionId: string) => void): void;
  close(): Promise<void>;
}

export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotImplementedError";
  }
}

export class ReconnectExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReconnectExhaustedError";
  }
}
