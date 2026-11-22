import { activityFromUpdateMeta } from "../status.js";
import { AcpConnection, AcpDisconnectedError, AcpRpcError, type Params } from "./connection.js";

export const PROTOCOL_VERSION = 1;

export interface SessionUpdate {
  sessionId?: string;
  update: Params;
  meta?: Record<string, unknown>;
}

export interface ClientOptions {
  command: string[];
  cwd?: string;
  bypassApproval: boolean;
  requestTimeoutMs: number;
}

export interface LoadResult {
  updates: SessionUpdate[];
  result: Params;
}

/** Answer a `session/request_permission` request from the agent. */
export function choosePermission(params: Params, bypassApproval: boolean): Params {
  const options: Params[] = Array.isArray(params?.options) ? params.options : [];
  const kindOf = (o: Params) => String(o?.kind ?? "").toLowerCase();
  const pick = bypassApproval
    ? options.find((o) => kindOf(o).includes("allow"))
    : options.find((o) => kindOf(o).includes("reject"));
  if (pick && pick.optionId !== undefined) {
    return { outcome: { outcome: "selected", optionId: pick.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

/**
 * A thin ACP client on top of one `devin acp` child process.
 */
export class AcpClient {
  private conn!: AcpConnection;
  private collectors = new Set<(u: SessionUpdate) => void>();
  private replaying = new Map<string, number>();
  private liveActivity = new Map<string, unknown>();
  readonly loaded = new Set<string>();
  initializeResult: Params;

  private constructor(private readonly options: ClientOptions) {}

  static async connect(options: ClientOptions): Promise<AcpClient> {
    const client = new AcpClient(options);
    client.conn = new AcpConnection({
      command: options.command,
      cwd: options.cwd,
      onRequest: (method, params) => client.onAgentRequest(method, params),
      onNotification: (method, params) => client.onNotification(method, params),
    });
    try {
      client.initializeResult = await client.conn.request(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        },
        options.requestTimeoutMs,
      );
    } catch (err) {
      client.conn.close();
      if (err instanceof AcpRpcError) throw new AcpDisconnectedError(`initialize failed: ${err.message}`);
      throw err;
    }
    return client;
  }

  get closed(): boolean {
    return this.conn.closed;
  }

  onClose(listener: (error: AcpDisconnectedError) => void): void {
    this.conn.onClose(listener);
  }

  close(): Promise<void> {
    return this.conn.close();
  }

  async listSessions(cursor?: string): Promise<{ sessions: Params[]; nextCursor?: string }> {
    const result = await this.conn.request("session/list", cursor ? { cursor } : {}, this.options.requestTimeoutMs);
    return {
      sessions: Array.isArray(result?.sessions) ? result.sessions : [],
      nextCursor: typeof result?.nextCursor === "string" ? result.nextCursor : undefined,
    };
  }

  async findSession(sessionId: string, maxPages = 10): Promise<Params | null> {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const { sessions, nextCursor } = await this.listSessions(cursor);
      const hit = sessions.find((s) => s?.sessionId === sessionId);
      if (hit) return hit;
      if (!nextCursor) return null;
      cursor = nextCursor;
    }
    return null;
  }

  /** Replays the history of a session. Does not start a turn. */
  async loadSession(sessionId: string, cwd: string): Promise<LoadResult> {
    const updates: SessionUpdate[] = [];
    const collect = (u: SessionUpdate) => {
      if (u.sessionId === sessionId) updates.push(u);
    };
    this.collectors.add(collect);
    this.replaying.set(sessionId, (this.replaying.get(sessionId) ?? 0) + 1);
    try {
      const result = await this.conn.request(
        "session/load",
        { sessionId, cwd, mcpServers: [] },
        this.options.requestTimeoutMs,
      );
      this.loaded.add(sessionId);
      return { updates, result };
    } finally {
      this.collectors.delete(collect);
      const n = (this.replaying.get(sessionId) ?? 1) - 1;
      if (n > 0) this.replaying.set(sessionId, n);
      else this.replaying.delete(sessionId);
    }
  }

  async newSession(cwd: string, meta?: Record<string, unknown>): Promise<Params> {
    const params: Params = { cwd, mcpServers: [] };
    if (meta && Object.keys(meta).length) params._meta = meta;
    const result = await this.conn.request("session/new", params, this.options.requestTimeoutMs);
    if (typeof result?.sessionId !== "string") throw new AcpRpcError(-32603, "session/new returned no sessionId");
    this.loaded.add(result.sessionId);
    return result;
  }

  request(method: string, params: Params): Promise<Params> {
    return this.conn.request(method, params, this.options.requestTimeoutMs);
  }

  /** Resolves when the turn ends (with the PromptResponse), so it has no timeout. */
  prompt(sessionId: string, text: string): Promise<Params> {
    return this.conn.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
  }

  cancel(sessionId: string): void {
    this.conn.notify("session/cancel", { sessionId });
  }

  private onNotification(method: string, params: Params): void {
    if (method !== "session/update" || !params) return;
    const rawUpdate = params.update;
    const update: SessionUpdate = {
      sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
      update: rawUpdate && typeof rawUpdate === "object" ? rawUpdate : {},
      meta: params._meta && typeof params._meta === "object" ? params._meta : undefined,
    };
    if (update.sessionId && !this.replaying.has(update.sessionId)) {
      let activity = activityFromUpdateMeta(update.meta);
      if (activity === undefined) activity = activityFromUpdateMeta(update.update._meta);
      if (activity !== undefined) this.liveActivity.set(update.sessionId, activity);
    }
    for (const collect of this.collectors) collect(update);
  }

  /** The latest `currentActivity` seen in a live (not replayed) `session/update`, or undefined. */
  activityOf(sessionId: string): unknown {
    return this.liveActivity.get(sessionId);
  }

  clearActivity(sessionId: string): void {
    this.liveActivity.delete(sessionId);
  }

  private onAgentRequest(method: string, params: Params): Params {
    if (method === "session/request_permission") return choosePermission(params, this.options.bypassApproval);
    throw new AcpRpcError(-32601, "not supported");
  }
}
