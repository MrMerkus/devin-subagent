import { AcpClient } from "../acp/client.js";
import { AcpDisconnectedError, AcpRpcError, type Params } from "../acp/connection.js";
import type { Config, Mode } from "../config.js";
import { parseMeta, summarizeTranscript } from "../status.js";
import { listModels, MODEL_NAME } from "./models.js";
import {
  ReconnectExhaustedError,
  type Backend,
  type CreateOptions,
  type CreatedSession,
  type Loaded,
  type Observation,
  type SessionRef,
  type SessionSummary,
  type TurnState,
} from "./types.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface ModelChoice {
  current: string | null;
  values: Array<{ value: string; name: string }>;
  apply: ((value: string) => Promise<Params>) | null;
}

export function acpCommand(cfg: Config, mode: Mode, model?: string | null): string[] {
  const extra = mode === "cloud" ? ["--cloud"] : ["--process-model", "in-process"];
  return [...cfg.devin_command, "acp", ...extra, ...(model ? ["--model", model] : [])];
}

/** How long devin_stop waits for the agent to confirm the end of the cancelled turn. */
const CANCEL_GRACE_MS = 5_000;

/**
 * The default backend: `devin acp --cloud` or `devin acp --process-model in-process`,
 * using the existing CLI login. Disconnects are retried internally up to a cap.
 */
export class AcpBackend implements Backend {
  readonly name = "acp";
  /** One `devin acp` process per mode and `--model` value. */
  private clients = new Map<string, Promise<AcpClient>>();
  private turns = new Map<string, TurnState>();
  private settled = new Map<string, Promise<void>>();
  private models: Promise<string[]> | null = null;
  private turnEndListeners: Array<(id: string) => void> = [];

  constructor(private readonly cfg: Config) {}

  onTurnEnd(listener: (sessionId: string) => void): void {
    this.turnEndListeners.push(listener);
  }

  async close(): Promise<void> {
    const pending = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(pending.map((p) => p.then((c) => c.close(), () => undefined)));
  }

  private client(mode: Mode, model: string | null): Promise<AcpClient> {
    const key = `${mode}\0${model ?? ""}`;
    let pending = this.clients.get(key);
    if (pending) return pending;
    pending = AcpClient.connect({
      command: acpCommand(this.cfg, mode, model),
      bypassApproval: this.cfg.bypass_approval,
      requestTimeoutMs: this.cfg.request_timeout_seconds * 1000,
    }).then((client) => {
      client.onClose(() => {
        if (this.clients.get(key) === pending) this.clients.delete(key);
      });
      return client;
    });
    pending.catch(() => {
      if (this.clients.get(key) === pending) this.clients.delete(key);
    });
    this.clients.set(key, pending);
    return pending;
  }

  /** Checks `model` against `devin models` (cached per server process). */
  private async checkModel(model: string): Promise<string> {
    if (!MODEL_NAME.test(model)) throw new AcpRpcError(-32602, `invalid model name "${model}"`);
    const pending = (this.models ??= listModels(this.cfg.devin_command));
    let available: string[];
    try {
      available = await pending;
    } catch (err) {
      if (this.models === pending) this.models = null;
      throw err;
    }
    if (!available.length) throw new AcpRpcError(-32602, "`devin models` listed no models, so the model cannot be checked");
    const match = available.find((m) => m === model) ?? available.find((m) => m.toLowerCase() === model.toLowerCase());
    if (!match) throw new AcpRpcError(-32602, `unknown model "${model}"; \`devin models\` lists: ${available.join(", ")}`);
    return match;
  }

  /** Runs `fn`, reconnecting on disconnects until the attempt or duration cap is hit. */
  private async withClient<T>(mode: Mode, fn: (client: AcpClient) => Promise<T>, model: string | null = null): Promise<T> {
    const { max_attempts, max_seconds, initial_backoff_ms } = this.cfg.reconnect;
    const started = Date.now();
    let attempt = 0;
    for (;;) {
      try {
        const client = await this.client(mode, model);
        if (client.closed) {
          this.clients.delete(`${mode}\0${model ?? ""}`);
          throw new AcpDisconnectedError("connection is closed");
        }
        return await fn(client);
      } catch (err) {
        if (!(err instanceof AcpDisconnectedError)) throw err;
        attempt++;
        const elapsed = (Date.now() - started) / 1000;
        if (attempt > max_attempts || elapsed >= max_seconds) {
          throw new ReconnectExhaustedError(
            `lost the connection to devin acp and could not reconnect (${attempt - 1} reconnect attempts, ${elapsed.toFixed(1)} s): ${err.message}`,
          );
        }
        const backoff = Math.min(initial_backoff_ms * 2 ** (attempt - 1), 30_000);
        await sleep(Math.min(backoff, Math.max(0, max_seconds * 1000 - (Date.now() - started))));
      }
    }
  }

  private async ensureLoaded(client: AcpClient, ref: SessionRef): Promise<void> {
    if (!client.loaded.has(ref.id)) await client.loadSession(ref.id, ref.cwd);
  }

  async create(options: CreateOptions): Promise<CreatedSession> {
    const spawnModel = options.model ? await this.checkModel(options.model) : null;
    return this.withClient(
      options.mode,
      async (client) => {
        const meta: Record<string, unknown> = {};
        // Not part of the measured protocol; sent in case the server honours it. The effective limit is reported.
        if (options.acuCap) meta["cognition.ai/maxAcuLimit"] = options.acuCap;
        const result = await client.newSession(options.cwd, meta);
        const id: string = result.sessionId;
        const choice = modelChoice(client, id, result);
        let model = choice.current ?? spawnModel;
        let modelNote: string | undefined;
        if (spawnModel && choice.current && choice.current.toLowerCase() !== spawnModel.toLowerCase()) {
          const match = choice.values.find((v) => v.value.toLowerCase() === spawnModel.toLowerCase());
          if (choice.apply && match) {
            const applied = await choice.apply(match.value);
            model = modelChoice(client, id, applied ?? {}).current ?? match.value;
          } else {
            modelNote = `started with --model ${spawnModel}, but the session reports model "${choice.current}"`;
          }
        } else if (spawnModel && !choice.current) {
          modelNote = `started with --model ${spawnModel}; the session does not report its model`;
        }
        const parsed = parseMeta(result._meta);
        this.turns.set(id, { inFlight: false, turnEnded: false, stopReason: null, error: null });
        return { id, url: parsed.url, model, spawnModel, modelNote, maxAcuLimit: parsed.maxAcuLimit };
      },
      spawnModel,
    );
  }

  async prompt(ref: SessionRef, text: string): Promise<void> {
    await this.withClient(
      ref.mode,
      async (client) => {
        await this.ensureLoaded(client, ref);
        const turn: TurnState = { inFlight: true, turnEnded: false, stopReason: null, error: null };
        this.turns.set(ref.id, turn);
        client.clearActivity(ref.id);
        // A late response to a prompt that was abandoned or replaced must not touch the current turn.
        const current = () => this.turns.get(ref.id) === turn && turn.inFlight;
        const settled = client.prompt(ref.id, text).then(
          (result) => {
            if (!current()) return;
            client.clearActivity(ref.id);
            turn.inFlight = false;
            turn.turnEnded = true;
            turn.stopReason = typeof result?.stopReason === "string" ? result.stopReason : null;
            this.emitTurnEnd(ref.id);
          },
          (err: Error) => {
            if (!current()) return;
            turn.inFlight = false;
            if (err instanceof AcpDisconnectedError) {
              // A cloud session keeps running server-side; status comes from session/list.
              if (ref.mode === "local") turn.error = `the local Devin process exited during the turn: ${err.message}`;
            } else {
              turn.turnEnded = true;
              turn.error = err.message;
            }
            this.emitTurnEnd(ref.id);
          },
        );
        this.settled.set(ref.id, settled);
      },
      ref.model ?? null,
    );
  }

  abandonTurn(sessionId: string): void {
    const turn = this.turns.get(sessionId);
    if (!turn?.inFlight) return;
    turn.inFlight = false;
    turn.turnEnded = true;
    this.settled.delete(sessionId);
    this.emitTurnEnd(sessionId);
  }

  private emitTurnEnd(id: string): void {
    for (const listener of this.turnEndListeners) listener(id);
  }

  private turn(id: string): TurnState {
    return { ...(this.turns.get(id) ?? { inFlight: false, turnEnded: false, stopReason: null, error: null }) };
  }

  async observe(ref: SessionRef): Promise<Observation> {
    const { session, live } = await this.withClient(
      ref.mode,
      async (client) => ({
        session: await client.findSession(ref.id),
        live: client.activityOf(ref.id),
      }),
      ref.model ?? null,
    );
    const meta = session ? parseMeta(session._meta) : null;
    if (meta && (meta.currentActivity == null || meta.currentActivity === "") && live !== undefined) meta.currentActivity = live;
    return { meta, turn: this.turn(ref.id) };
  }

  async load(ref: SessionRef): Promise<Loaded> {
    const { updates, result } = await this.withClient(ref.mode, (client) => client.loadSession(ref.id, ref.cwd), ref.model ?? null);
    return { meta: result?._meta ? parseMeta(result._meta) : null, transcript: summarizeTranscript(updates), updates };
  }

  async cancel(ref: SessionRef): Promise<boolean | null> {
    const turn = this.turns.get(ref.id);
    const settled = turn?.inFlight ? this.settled.get(ref.id) : undefined;
    await this.withClient(
      ref.mode,
      async (client) => {
        await this.ensureLoaded(client, ref);
        client.cancel(ref.id);
      },
      ref.model ?? null,
    );
    if (turn) turn.stopReason = turn.stopReason ?? "cancelled";
    if (!settled) return null;
    let timer: NodeJS.Timeout | undefined;
    const confirmed = await Promise.race([
      settled.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), CANCEL_GRACE_MS))),
    ]);
    clearTimeout(timer);
    return confirmed;
  }

  async list(mode: Mode, limit: number): Promise<SessionSummary[]> {
    return this.withClient(mode, async (client) => {
      const out: SessionSummary[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10 && out.length < limit; page++) {
        const { sessions, nextCursor } = await client.listSessions(cursor);
        for (const s of sessions) {
          if (typeof s?.sessionId !== "string") continue;
          out.push({ id: s.sessionId, meta: parseMeta(s._meta), title: typeof s.title === "string" ? s.title : null });
        }
        if (!nextCursor) break;
        cursor = nextCursor;
      }
      return out.slice(0, limit);
    });
  }
}

function modelChoice(client: AcpClient, sessionId: string, result: Params): ModelChoice {
  const options: Params[] = Array.isArray(result?.configOptions) ? result.configOptions : [];
  const opt = options.find((o) => o?.category === "model") ?? options.find((o) => /model/i.test(String(o?.id ?? "")));
  if (opt) {
    const values = (Array.isArray(opt.options) ? opt.options : [])
      .filter((v: Params) => v && v.value !== undefined)
      .map((v: Params) => ({ value: String(v.value), name: String(v.name ?? v.value) }));
    return {
      current: opt.currentValue != null ? String(opt.currentValue) : null,
      values,
      apply: (value) => client.request("session/set_config_option", { sessionId, configId: opt.id, value }),
    };
  }
  const models = result?.models;
  if (models && Array.isArray(models.availableModels)) {
    return {
      current: models.currentModelId != null ? String(models.currentModelId) : null,
      values: models.availableModels.map((m: Params) => ({ value: String(m.modelId), name: String(m.name ?? m.modelId) })),
      apply: (modelId) => client.request("session/set_model", { sessionId, modelId }),
    };
  }
  return { current: null, values: [], apply: null };
}
