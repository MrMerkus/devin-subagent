import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Config, Mode } from "./config.js";
import { ReconnectExhaustedError, NotImplementedError, type Backend, type SessionRef } from "./backend/types.js";
import { createLocalBranch, diffHeads, localBase, lsRemoteHeads, resolveRemote, violationsOf, type BranchChange, type Heads } from "./git.js";
import { acquireLock, LockBusyError, withFileLockSync, writeLockOwner, type Lock } from "./lock.js";
import { buildFollowUp, buildTask, pushRule, validateRunInput, ValidationError } from "./rules.js";
import { classify, eventPage, listSaysTurnOver, type Classification, type RunStatus, type SessionMeta, type Transcript } from "./status.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FINAL: ReadonlySet<RunStatus> = new Set(["done", "error", "stopped"]);
/** The turn is over and the last message decides the status. */
const TURN_OVER: ReadonlySet<RunStatus> = new Set(["done", "question", "idle"]);

function acuNote(requested: number | null, effective: unknown): string {
  if (requested == null) {
    return effective == null ? "no acu_cap requested" : `no acu_cap requested; the session reports maxAcuLimit ${String(effective)}`;
  }
  if (effective == null) {
    return `acu_cap ${requested} is advisory in ACP mode: devin acp did not report a limit for this session, so it is not known to be enforced`;
  }
  if (Number(effective) === requested) return `the session reports maxAcuLimit ${String(effective)}, equal to acu_cap`;
  return `acu_cap ${requested} is advisory in ACP mode and was not applied: the session's own limit is maxAcuLimit ${String(effective)}`;
}

export interface RunRecord {
  id: string;
  backendId?: string;
  queued?: boolean;
  stoppedBeforeStart?: boolean;
  startError?: string;
  title?: string;
  tags?: string[];
  mode: Mode;
  repo: string | null;
  branch: string | null;
  cwd: string;
  remote: string | null;
  before: Heads | null;
  remoteError: string | null;
  model: string | null;
  /** `--model` the agent process was started with; follow-ups use the same process. */
  spawnModel?: string | null;
  url: string | null;
  acuCap: number | null;
  /** `cognition.ai/maxAcuLimit` reported by the server (the limit that actually applies). */
  maxAcuLimit?: unknown;
  createdAt: string;
  stoppedByUs: boolean;
  lastReported: RunStatus;
  turns: number;
  /** When the last prompt was sent (service clock, epoch ms). */
  lastPromptAt?: number | null;
  resultPath: string;
}

export interface RunInput {
  task: string;
  mode: Mode;
  model?: string;
  repo: string;
  branch: string;
  schema?: unknown;
  acu_cap?: number;
  pre_command?: string;
  base_branch?: string;
  title?: string;
  tags?: string[];
}

export interface RunResponse {
  id: string;
  url: string | null;
  mode: Mode;
  model: string | null;
  model_note?: string;
  branch: string;
  push_permission: string;
  acu_cap: number | null;
  max_acu_limit: unknown;
  acu_cap_note: string;
  status: RunStatus;
  result_path: string;
  remote_check: "ok" | "unavailable";
  remote_check_error?: string;
  remote_check_note?: string;
}

export interface StatusReport {
  id: string;
  status: RunStatus;
  reason?: string;
  url: string | null;
  mode: Mode;
  model: string | null;
  branch: string | null;
  branch_tip: string | null;
  pending_request?: unknown;
  user_action_required?: unknown;
  session_status: string | null;
  max_acu_limit: unknown;
  current_activity?: unknown;
  /** null when the remote check is unavailable (nothing could be compared). */
  violations: string[] | null;
  pushes: BranchChange[] | null;
  remote_check: "ok" | "unavailable";
  remote_check_error?: string;
  remote_check_note?: string;
  last_message: string | null;
  result_path: string;
  timed_out?: boolean;
  waited_seconds?: number;
}

interface Snapshot {
  status: RunStatus;
  reason?: string;
  meta: SessionMeta | null;
  transcript?: Transcript;
  /** The agent could not be reached: do not try to read the history again. */
  unreachable?: boolean;
  /** The turn looks over but the history does not show its final message yet: load it again. */
  reload?: boolean;
}

type QueueEntry = { rec: RunRecord } & ({ input: RunInput; base?: string } | { reply: string });

/** First delay before reloading a history that lags behind the listing; doubles up to the poll interval. */
const RELOAD_BACKOFF_MS = 1000;

export interface ServiceOptions {
  /** Working directory sent with sessions (defaults to process.cwd()). */
  cwd?: string;
  /** Clock for prompt-age decisions (defaults to Date.now); injectable for tests. */
  now?: () => number;
}

export class Service {
  private readonly cwd: string;
  private readonly now: () => number;
  private readonly reloadPending = new Set<string>();
  private readonly runsPath: string;
  private readonly lockPath: string;
  private runs = new Map<string, RunRecord>();
  private locks = new Map<string, Lock>();
  private readonly queue: QueueEntry[] = [];
  private readonly dispatched = new Set<string>();
  private draining?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private closing = false;
  private loadCache = new Map<string, { key: string; transcript: Transcript; meta: SessionMeta | null }>();

  constructor(
    private readonly cfg: Config,
    private readonly backend: Backend,
    options: ServiceOptions = {},
  ) {
    this.cwd = options.cwd ?? process.cwd();
    this.now = options.now ?? Date.now;
    mkdirSync(cfg.state_dir, { recursive: true });
    this.runsPath = join(cfg.state_dir, "runs.json");
    this.lockPath = join(cfg.state_dir, "local.lock");
    this.readRuns();
    backend.onTurnEnd((id) => this.releaseLock(this.publicId(id)));
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.retry);
    await this.draining;
    for (const { rec } of this.queue.splice(0)) this.failStart(rec, "server closed before the run started");
    for (const id of [...this.locks.keys()]) this.releaseLock(id);
    await this.backend.close();
  }

  private validate(input: RunInput): void {
    validateRunInput(input, this.cfg.branch_prefix);
    if (input.mode !== "cloud" && input.mode !== "local") throw new ValidationError('mode must be "cloud" or "local"');
  }

  async run(input: RunInput): Promise<RunResponse> {
    this.validate(input);
    return this.start(input, await this.resolveBase(input));
  }

  private async resolveBase(input: RunInput): Promise<string | undefined> {
    if (input.base_branch === undefined) return;
    const repo = input.repo.trim();
    if (!isDir(repo)) {
      const matches = await Promise.all([resolveRemote(this.cwd), resolveRemote(repo)])
        .then(([here, requested]) => here === requested, () => false);
      if (!matches) throw new ValidationError("base_branch requires a local checkout of the requested repository; no fetch was attempted");
    }
    return localBase(isDir(repo) ? repo : this.cwd, input.base_branch);
  }

  async runBatch(inputs: RunInput[]): Promise<Array<RunResponse | { status: "error"; error: string }>> {
    inputs.forEach((input) => this.validate(input));
    const bases = await Promise.all(inputs.map((input) => this.resolveBase(input)));
    return Promise.all(inputs.map(async (input, i) => {
      const base = bases[i];
      if (input.mode === "cloud") {
        try { return await this.start(input, base); }
        catch (err) { return { status: "error", error: String(err) }; }
      }
      const id = `devin-queued-${randomUUID()}`;
      const rec: RunRecord = {
        id, mode: input.mode, repo: input.repo.trim(), branch: input.branch.trim(),
        cwd: this.cwd, remote: null, before: null, remoteError: "run has not started",
        model: input.model ?? this.cfg.default_model, url: null, acuCap: input.acu_cap ?? this.cfg.acu_cap,
        title: input.title, tags: input.tags,
        queued: true, createdAt: new Date().toISOString(), stoppedByUs: false, lastReported: "queued", turns: 0,
        resultPath: join(this.cfg.state_dir, "results", id, "sonuc.md"),
      };
      this.save(rec);
      this.queue.push({ input, rec, base });
      this.kickQueue();
      return this.runResponse(rec, "queued");
    }));
  }

  private kickQueue(): void {
    if (this.closing || this.draining || this.retry || this.locks.size || !this.queue.length) return;
    this.draining = this.drainQueue().finally(() => {
      this.draining = undefined;
      this.kickQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    while (!this.closing && !this.locks.size && this.queue.length) {
      const entry = this.queue[0]!;
      const { rec } = entry;
      try {
        if ("reply" in entry) {
          const lock = await acquireLock(this.lockPath, rec.id);
          if (!this.queue.includes(entry)) {
            lock.release();
          } else {
            this.dispatched.add(rec.id);
            this.locks.set(rec.id, lock);
            await this.sendMessage(rec, entry.reply);
          }
        } else {
          await this.start(entry.input, entry.base, rec);
        }
      } catch (err) {
        if (err instanceof LockBusyError && this.queue.includes(entry) && !this.dispatched.has(rec.id)) {
          if (!this.closing) this.retry = setTimeout(() => {
            this.retry = undefined;
            this.kickQueue();
          }, 100);
          return;
        }
        if (this.queue.includes(entry)) this.failStart(rec, String(err));
      } finally {
        this.dispatched.delete(rec.id);
      }
      this.removeQueued(entry);
    }
  }

  private removeQueued(entry: QueueEntry): void {
    const index = this.queue.indexOf(entry);
    if (index !== -1) this.queue.splice(index, 1);
  }

  private failStart(rec: RunRecord, reason: string): void {
    rec.queued = false;
    rec.startError = reason;
    this.save(rec);
  }

  private async start(input: RunInput, base?: string, queued?: RunRecord): Promise<RunResponse> {
    const repo = input.repo.trim();
    const branch = input.branch.trim();
    const cwd = input.mode === "local" && isDir(repo) ? repo : this.cwd;
    const acuCap = input.acu_cap ?? this.cfg.acu_cap;
    let lock: Lock | null = null;
    if (input.mode === "local") lock = await acquireLock(this.lockPath, "a starting local run");
    try {
      if (queued?.stoppedBeforeStart) return this.runResponse(queued, "stopped");
      if (base && input.mode === "local") await createLocalBranch(cwd, branch, base);
      let remote: string | null = null;
      let before: Heads | null = null;
      let remoteError: string | null = null;
      try {
        remote = await resolveRemote(repo);
        before = await lsRemoteHeads(remote);
      } catch (err) {
        remoteError = (err as Error).message;
      }
      if (queued?.stoppedBeforeStart) return this.runResponse(queued, "stopped");
      if (queued) this.dispatched.add(queued.id);
      const created = await this.backend.create({
        mode: input.mode,
        cwd,
        model: input.model ?? this.cfg.default_model,
        acuCap,
      });
      const active: RunRecord = {
        id: queued?.id ?? created.id,
        backendId: queued ? created.id : undefined,
        queued: Boolean(queued),
        title: input.title,
        tags: input.tags,
        mode: input.mode,
        repo,
        branch,
        cwd,
        remote,
        before,
        remoteError,
        model: created.model,
        spawnModel: created.spawnModel,
        url: created.url,
        acuCap,
        maxAcuLimit: created.maxAcuLimit ?? null,
        createdAt: new Date().toISOString(),
        stoppedByUs: false,
        lastReported: "running",
        turns: 1,
        resultPath: queued?.resultPath ?? join(this.cfg.state_dir, "results", created.id, "sonuc.md"),
      };
      const rec = queued ? Object.assign(queued, active) : active;
      if (lock) {
        this.locks.set(rec.id, lock);
        writeLockOwner(this.lockPath, rec.id);
      }
      this.save(rec);
      const text = buildTask({
        task: input.task,
        repo,
        branch,
        schema: input.schema,
        base: base ? { branch: input.base_branch!, commit: base, created: input.mode === "local" } : undefined,
        preCommand: input.pre_command,
        extraRules: this.cfg.task_rules,
      });
      const sentAt = this.now();
      await this.backend.prompt(this.ref(rec), text);
      rec.queued = false;
      rec.lastPromptAt = sentAt;
      this.save(rec);
      if (!rec.url || rec.maxAcuLimit == null) {
        try {
          const meta = (await this.backend.observe(this.ref(rec))).meta;
          rec.url ??= meta?.url ?? null;
          if (rec.maxAcuLimit == null) rec.maxAcuLimit = meta?.maxAcuLimit ?? null;
          this.save(rec);
        } catch {
          // optional
        }
      }
      lock = null;
      return this.runResponse(rec, "running", created.modelNote);
    } finally {
      if (lock) {
        const owner = [...this.locks.entries()].find(([, held]) => held === lock)?.[0];
        if (owner) this.releaseLock(owner);
        else lock.release();
      }
    }
  }

  private runResponse(rec: RunRecord, status: RunStatus, modelNote?: string): RunResponse {
    const branch = rec.branch!;
    const acuCap = rec.acuCap;
    return {
      id: rec.id,
      url: rec.url,
      mode: rec.mode,
      model: rec.model,
      ...(modelNote ? { model_note: modelNote } : {}),
      branch,
      push_permission: pushRule(branch),
      acu_cap: acuCap,
      max_acu_limit: rec.maxAcuLimit ?? null,
      acu_cap_note: acuNote(acuCap, rec.maxAcuLimit ?? null),
      status,
      result_path: rec.resultPath,
      ...this.remoteCheck(rec.before !== null, rec.remoteError),
    };
  }

  async wait(id: string, seconds?: number, onTick?: (elapsedSeconds: number, status: RunStatus) => void): Promise<StatusReport> {
    const rec = this.get(id);
    const timeout = Math.max(0, Math.min(seconds ?? this.cfg.wait_default_seconds, this.cfg.wait_max_seconds));
    const started = Date.now();
    const deadline = started + timeout * 1000;
    const baseline = rec.lastReported;
    const pollMs = this.cfg.poll_interval_seconds * 1000;
    let reloadDelay = RELOAD_BACKOFF_MS;
    let snap: Snapshot;
    for (;;) {
      snap = await this.snapshotOrError(rec, false);
      if (FINAL.has(snap.status) || snap.status !== baseline || Date.now() >= deadline) break;
      onTick?.((Date.now() - started) / 1000, snap.status);
      let delay = pollMs;
      if (snap.reload) {
        delay = Math.min(reloadDelay, pollMs);
        reloadDelay = Math.min(reloadDelay * 2, Math.max(pollMs, RELOAD_BACKOFF_MS));
      } else {
        reloadDelay = RELOAD_BACKOFF_MS;
      }
      await sleep(Math.max(0, Math.min(delay, deadline - Date.now())));
    }
    const report = await this.finish(rec, snap);
    rec.lastReported = report.status;
    this.save(rec);
    const timedOut = report.status === baseline && !FINAL.has(report.status);
    return { ...report, timed_out: timedOut, waited_seconds: Math.round((Date.now() - started) / 100) / 10 };
  }

  async waitAll(ids: string[], seconds?: number): Promise<StatusReport[]> {
    const records = [...new Set(ids)].map((id) => this.get(id));
    const baseline = records.map((rec) => rec.lastReported);
    const started = Date.now();
    const deadline = started + 1000 * Math.max(0, Math.min(seconds ?? this.cfg.wait_default_seconds, this.cfg.wait_max_seconds));
    const poll = this.cfg.poll_interval_seconds * 1000;
    const snaps: Snapshot[] = records.map((rec) => ({ status: rec.queued ? "queued" : "running", meta: null }));
    const isReady = (status: RunStatus, i: number) => FINAL.has(status) || (TURN_OVER.has(status) && status !== baseline[i]);
    let delay = RELOAD_BACKOFF_MS;
    for (let first = true; first || Date.now() < deadline; first = false) {
      let wake!: () => void;
      const outcome = new Promise<void>((resolve) => { wake = resolve; });
      const observed = Promise.all(records.map(async (rec, i) => {
        const snap = await this.snapshotOrError(rec, false);
        snaps[i] = snap;
        if (isReady(snap.status, i)) wake();
      }));
      let timer: NodeJS.Timeout | undefined;
      const remaining = deadline - Date.now();
      // Give a zero-second call one observation. Otherwise an unrelated reconnect must not delay a ready result.
      const expired = remaining > 0 ? new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }) : observed;
      try {
        await Promise.race([observed, outcome, expired]);
      } finally {
        clearTimeout(timer);
      }
      if (snaps.some(({ status }, i) => isReady(status, i)) || Date.now() >= deadline || !records.length) break;
      const reload = snaps.some((snap) => snap.reload);
      await sleep(Math.max(0, Math.min(reload ? delay : poll, poll, deadline - Date.now())));
      delay = reload ? Math.min(delay * 2, Math.max(poll, RELOAD_BACKOFF_MS)) : RELOAD_BACKOFF_MS;
    }
    const timedOut = !snaps.some(({ status }, i) => isReady(status, i));
    const reports = await Promise.all(records.map((rec, i) => this.finish(rec, snaps[i]!)));
    return reports.map((report, i) => {
      const rec = records[i]!;
      rec.lastReported = report.status;
      this.save(rec);
      return { ...report, timed_out: timedOut, waited_seconds: Math.round((Date.now() - started) / 100) / 10 };
    });
  }

  /** Read-only: replays the history to read the last message; never sends anything to the session. */
  async status(id: string): Promise<StatusReport> {
    const rec = this.get(id);
    return this.finish(rec, await this.snapshotOrError(rec, true));
  }

  async message(id: string, text: string): Promise<{ id: string; status: RunStatus; model: string | null; sent: boolean }> {
    if (!text || !text.trim()) throw new ValidationError("text is required");
    const rec = this.get(id);
    if (rec.queued || rec.startError || rec.stoppedBeforeStart) throw new ValidationError("session is not ready for a message");
    if (rec.mode === "local" && !this.locks.has(rec.id)) {
      try {
        const lock = await acquireLock(this.lockPath, rec.id);
        this.locks.set(rec.id, lock);
      } catch (err) {
        if (!(err instanceof LockBusyError) ||
          (rec.lastReported !== "question" && (await this.snapshotOrError(rec, false)).status !== "question")) throw err;
        if (rec.queued) throw new ValidationError("an answer is already queued");
        rec.queued = true;
        rec.lastReported = "queued";
        this.save(rec);
        this.queue.unshift({ rec, reply: text });
        this.kickQueue();
        return { id: rec.id, status: "queued", model: rec.model, sent: false };
      }
    }
    await this.sendMessage(rec, text);
    return { id: rec.id, status: "running", model: rec.model, sent: true };
  }

  private async sendMessage(rec: RunRecord, text: string): Promise<void> {
    const sentAt = this.now();
    try {
      await this.backend.prompt(this.ref(rec), buildFollowUp(text, rec.branch));
    } catch (err) {
      this.releaseLock(rec.id);
      throw err;
    }
    rec.stoppedByUs = false;
    rec.queued = false;
    rec.lastReported = "running";
    rec.turns++;
    rec.lastPromptAt = sentAt;
    this.loadCache.delete(rec.id);
    this.save(rec);
  }

  async stop(id: string): Promise<{ id: string; status: RunStatus; cancel_confirmed: boolean | null }> {
    const rec = this.get(id);
    if (rec.stoppedBeforeStart) return { id: rec.id, status: "stopped", cancel_confirmed: null };
    if (rec.queued && !this.dispatched.has(rec.id)) {
      const entry = this.queue.find((item) => item.rec === rec);
      if (entry) this.removeQueued(entry);
      rec.queued = false;
      rec.stoppedByUs = true;
      rec.stoppedBeforeStart = entry ? "input" in entry : !rec.backendId;
      rec.lastReported = "stopped";
      this.save(rec);
      return { id: rec.id, status: "stopped", cancel_confirmed: null };
    }
    if (rec.queued || rec.startError) throw new ValidationError("session is not ready to stop");
    const confirmed = await this.backend.cancel(this.ref(rec));
    rec.stoppedByUs = true;
    this.releaseLock(rec.id);
    this.save(rec);
    return { id: rec.id, status: "stopped", cancel_confirmed: confirmed };
  }

  async events(id: string, limit = 20, after = 0) {
    const rec = this.get(id);
    if (rec.queued || rec.startError || rec.stoppedBeforeStart) return { id: rec.id, ...eventPage([], after, limit) };
    const loaded = await this.backend.load(this.ref(rec));
    return { id: rec.id, ...eventPage(loaded.updates ?? [], after, limit) };
  }

  async list(mode: Mode = "cloud", limit = 20, filters: { title?: string; tags?: string[] } = {}): Promise<Array<Record<string, unknown>>> {
    this.readRuns();
    const sessions = await this.backend.list(mode, filters.title || filters.tags?.length ? 200 : limit);
    const listed = sessions.map((s) => {
      const id = this.publicId(s.id);
      const rec = this.runs.get(id);
      const c = classify({
        meta: s.meta,
        inFlight: false,
        stoppedByUs: rec?.stoppedByUs ?? false,
        turnEnded: false,
      });
      return {
        id,
        status: rec?.queued ? "queued" : c.status === "needs_transcript" ? "turn_finished" : c.status,
        session_status: s.meta.statusEnum,
        title: rec?.title ?? s.title,
        tags: rec?.tags ?? [],
        url: s.meta.url,
        updated_at: s.meta.updatedAt,
        tracked: Boolean(rec),
        ...(rec ? { branch: rec.branch, mode: rec.mode } : {}),
      };
    });
    const listedIds = new Set(listed.map((s) => s.id));
    for (const rec of this.runs.values()) {
      if (rec.mode !== mode || listedIds.has(rec.id) || (!rec.queued && !rec.startError && !rec.stoppedBeforeStart)) continue;
      listed.unshift({
        id: rec.id, status: rec.queued ? "queued" : rec.stoppedBeforeStart ? "stopped" : "error", session_status: null,
        title: rec.title ?? null, tags: rec.tags ?? [], url: rec.url, updated_at: rec.createdAt,
        tracked: true, branch: rec.branch, mode: rec.mode,
      });
    }
    return listed.filter((s) =>
      (!filters.title || s.title?.toLowerCase().includes(filters.title.toLowerCase())) &&
      (!filters.tags || filters.tags.every((tag) => s.tags.includes(tag))),
    ).slice(0, limit);
  }

  private publicId(backendId: string): string {
    return [...this.runs.values()].find((rec) => rec.backendId === backendId)?.id ?? backendId;
  }

  private ref(rec: RunRecord): SessionRef {
    return { id: rec.backendId ?? rec.id, mode: rec.mode, cwd: rec.cwd, model: rec.spawnModel ?? null };
  }

  private get(id: string): RunRecord {
    const key = (id ?? "").trim();
    if (!key) throw new ValidationError("id is required");
    let rec = this.runs.get(key);
    if (!rec) {
      this.readRuns();
      rec = this.runs.get(key);
    }
    if (rec) return rec;
    if (!/^devin-[A-Za-z0-9_-]+$/.test(key)) throw new ValidationError(`unknown session id "${key}"`);
    // A session not started by this server (e.g. from devin_list): track it read-mostly.
    rec = {
      id: key,
      mode: "cloud",
      repo: null,
      branch: null,
      cwd: this.cwd,
      remote: null,
      before: null,
      remoteError: "session not started by devin-subagent",
      model: null,
      url: null,
      acuCap: null,
      createdAt: new Date().toISOString(),
      stoppedByUs: false,
      lastReported: "idle",
      turns: 0,
      resultPath: join(this.cfg.state_dir, "results", key, "sonuc.md"),
    };
    this.save(rec);
    return rec;
  }

  private async snapshotOrError(rec: RunRecord, forceLoad: boolean): Promise<Snapshot> {
    if (rec.stoppedBeforeStart) return { status: "stopped", meta: null, unreachable: true };
    if (rec.queued) return { status: "queued", meta: null, unreachable: true };
    if (rec.startError) return { status: "error", reason: rec.startError, meta: null, unreachable: true };
    try {
      return await this.snapshot(rec, forceLoad);
    } catch (err) {
      if (err instanceof NotImplementedError || err instanceof ValidationError) throw err;
      const reason = err instanceof ReconnectExhaustedError ? err.message : `status check failed: ${(err as Error).message}`;
      return { status: "error", reason, meta: null, unreachable: true };
    }
  }

  private async snapshot(rec: RunRecord, forceLoad: boolean): Promise<Snapshot> {
    const ref = this.ref(rec);
    const obs = await this.backend.observe(ref);
    let meta = obs.meta;
    const base = {
      inFlight: obs.turn.inFlight,
      stoppedByUs: rec.stoppedByUs,
      turnEnded: obs.turn.turnEnded,
      stopReason: obs.turn.stopReason,
      turnError: obs.turn.error,
      promptsSent: rec.turns,
      now: this.now(),
      lastPromptAt: rec.lastPromptAt ?? null,
    };
    let c: Classification = classify({ ...base, meta });
    let transcript: Transcript | undefined;
    if (forceLoad || c.status === "needs_transcript") {
      const force = forceLoad || this.reloadPending.has(rec.id);
      const loaded = await this.loadCached(rec, meta, `${obs.turn.inFlight}:${obs.turn.turnEnded}`, force);
      transcript = loaded.transcript;
      if (loaded.meta) {
        const live = meta?.currentActivity;
        meta = { ...loaded.meta };
        if ((meta.currentActivity == null || meta.currentActivity === "") && live != null) meta.currentActivity = live;
      }
      c = classify({ ...base, meta, transcript });
    }
    if (c.status === "needs_transcript") c = { status: "running" };
    const reload = "reload" in c && c.reload === true;
    if (reload) this.reloadPending.add(rec.id);
    else this.reloadPending.delete(rec.id);
    // The session/prompt response may never arrive (cloud connection dropped): the listing wins.
    if (obs.turn.inFlight && TURN_OVER.has(c.status) && listSaysTurnOver(obs.meta)) this.backend.abandonTurn(ref.id);
    return { status: c.status, reason: "reason" in c ? c.reason : undefined, meta, transcript, ...(reload ? { reload } : {}) };
  }

  /** session/load replays the whole history, so it is only repeated when the listing changed. */
  private async loadCached(rec: RunRecord, meta: SessionMeta | null, turnKey: string, force: boolean) {
    const key =
      meta?.updatedAt != null
        ? JSON.stringify([
            meta.updatedAt,
            meta.statusEnum,
            meta.sessionStatus,
            meta.pendingRequest,
            meta.userActionRequired,
            meta.currentActivity,
            rec.turns,
            turnKey,
          ])
        : null;
    const cached = this.loadCache.get(rec.id);
    if (!force && key && cached && cached.key === key) return cached;
    const loaded = await this.backend.load(this.ref(rec));
    const entry = { key: key ?? "", transcript: loaded.transcript, meta: loaded.meta };
    if (key) this.loadCache.set(rec.id, entry);
    return entry;
  }

  private async finish(rec: RunRecord, snap: Snapshot): Promise<StatusReport> {
    let transcript = snap.transcript;
    if (!transcript && snap.status !== "running" && !snap.unreachable) {
      try {
        transcript = (await this.loadCached(rec, snap.meta, "final", false)).transcript;
      } catch {
        // keep the status even if the history cannot be read
      }
    }
    if (TURN_OVER.has(snap.status) && transcript?.lastAgentMessage == null && !snap.unreachable) {
      try {
        transcript = (await this.loadCached(rec, snap.meta, "final", true)).transcript;
      } catch {
        // reported below
      }
    }
    if (snap.meta?.maxAcuLimit != null && snap.meta.maxAcuLimit !== rec.maxAcuLimit) rec.maxAcuLimit = snap.meta.maxAcuLimit;
    if (snap.status !== "running" && snap.status !== "queued") this.releaseLock(rec.id);
    if (snap.meta?.url && !rec.url) rec.url = snap.meta.url;
    let after: Heads | null = null;
    let remoteError = rec.remoteError;
    if (rec.remote) {
      try {
        after = await lsRemoteHeads(rec.remote);
      } catch (err) {
        remoteError = (err as Error).message;
      }
    }
    const checked = Boolean(rec.before && after);
    const changes = checked ? diffHeads(rec.before!, after!) : [];
    const activity = snap.meta?.currentActivity;
    const report: StatusReport = {
      id: rec.id,
      status: snap.status,
      ...(snap.reason ? { reason: snap.reason } : {}),
      url: rec.url,
      mode: rec.mode,
      model: rec.model,
      branch: rec.branch,
      branch_tip: rec.branch && after ? (after[rec.branch] ?? null) : null,
      ...(snap.meta?.pendingRequest != null ? { pending_request: snap.meta.pendingRequest } : {}),
      ...(snap.meta?.userActionRequired != null && snap.status !== "running"
        ? { user_action_required: snap.meta.userActionRequired }
        : {}),
      session_status: snap.meta?.statusEnum ?? null,
      max_acu_limit: rec.maxAcuLimit ?? null,
      ...(snap.status === "running" && activity != null && activity !== "" ? { current_activity: activity } : {}),
      violations: checked ? violationsOf(changes, this.cfg.branch_prefix) : null,
      pushes: checked ? changes.filter((c) => c.branch.startsWith(this.cfg.branch_prefix)) : null,
      ...this.remoteCheck(checked, remoteError),
      last_message: transcript?.lastAgentMessage ?? null,
      result_path: rec.resultPath,
    };
    this.writeResult(report);
    return report;
  }

  private remoteCheck(
    ok: boolean,
    error: string | null,
  ): { remote_check: "ok" | "unavailable"; remote_check_error?: string; remote_check_note?: string } {
    if (ok) return { remote_check: "ok" };
    return {
      remote_check: "unavailable",
      remote_check_error: error ?? "the remote branches could not be read",
      remote_check_note: "remote_check: unavailable - pushes and VIOLATIONs were NOT checked for this run.",
    };
  }

  private writeResult(r: StatusReport): void {
    const lines = [
      `# devin-subagent result`,
      ``,
      `- id: ${r.id}`,
      `- status: ${r.status}${r.reason ? ` (${r.reason})` : ""}`,
      `- url: ${r.url ?? "-"}`,
      `- mode: ${r.mode}`,
      `- model: ${r.model ?? "-"}`,
      `- branch: ${r.branch ?? "-"}`,
      `- branch tip: ${r.branch_tip ?? "-"}`,
      `- remote check: ${r.remote_check}${r.remote_check_error ? ` (${r.remote_check_error})` : ""}`,
      `- updated: ${new Date().toISOString()}`,
      ``,
      `## Violations`,
      ``,
      ...(r.violations === null
        ? [r.remote_check_note ?? "remote_check: unavailable"]
        : r.violations.length
          ? r.violations.map((v) => `- ${v}`)
          : ["none"]),
      ``,
      `## Last message`,
      ``,
      r.last_message ??
        (TURN_OVER.has(r.status)
          ? "(the session history has no agent message for this turn)"
          : r.status === "running"
            ? "(no message yet)"
            : "(no message)"),
      ``,
    ];
    mkdirSync(join(r.result_path, ".."), { recursive: true });
    writeFileSync(r.result_path, lines.join("\n"));
  }

  private releaseLock(id: string): void {
    const lock = this.locks.get(id);
    if (!lock) return;
    this.locks.delete(id);
    lock.release();
    this.kickQueue();
  }

  private readRuns(): void {
    try {
      const data = JSON.parse(readFileSync(this.runsPath, "utf8"));
      for (const [id, rec] of Object.entries<RunRecord>(data.runs ?? {})) {
        if (!this.runs.has(id)) this.runs.set(id, rec);
      }
    } catch {
      // no state yet
    }
  }

  private save(rec: RunRecord): void {
    this.runs.set(rec.id, rec);
    withFileLockSync(this.runsPath, () => {
      let data: { runs: Record<string, RunRecord> } = { runs: {} };
      try {
        data = JSON.parse(readFileSync(this.runsPath, "utf8"));
        data.runs ??= {};
      } catch {
        // first write
      }
      data.runs[rec.id] = rec;
      const tmp = `${this.runsPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2));
      renameSync(tmp, this.runsPath);
    });
  }
}

function isDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
