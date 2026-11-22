import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Params = any;

export class AcpDisconnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpDisconnectedError";
  }
}

/** The agent command cannot be started at all (e.g. ENOENT); retrying cannot help. */
export class DevinNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevinNotFoundError";
  }
}

export class AcpRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

export type AgentRequestHandler = (method: string, params: Params) => Promise<unknown> | unknown;
export type NotificationHandler = (method: string, params: Params) => void;

interface Pending {
  method: string;
  resolve: (value: Params) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export interface ConnectionOptions {
  command: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onRequest: AgentRequestHandler;
  onNotification: NotificationHandler;
}

/**
 * JSON-RPC 2.0 over a child process's stdio, one JSON object per line.
 */
export class AcpConnection {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stderrTail = "";
  private closeListeners: Array<(error: AcpDisconnectedError) => void> = [];
  closed = false;
  /** Settles once the child process is gone (or could not be started). */
  readonly exited: Promise<void>;

  constructor(private readonly options: ConnectionOptions) {
    const [cmd, ...args] = options.command;
    if (!cmd) throw new Error("empty devin command");
    this.child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let markExited!: () => void;
    this.exited = new Promise((resolve) => (markExited = resolve));
    this.child.on("close", () => markExited());
    this.child.on("error", (err: NodeJS.ErrnoException) => {
      if (this.child.pid === undefined) markExited();
      if (err.code === "ENOENT" || err.code === "EACCES" || err.code === "ENOTDIR") {
        this.shutdown(
          `failed to run ${cmd}: ${err.message}`,
          new DevinNotFoundError(
            `devin CLI not found: could not run "${cmd}" (${err.code}). Install the Devin CLI and log in, or set "devin_command" in the config.`,
          ),
        );
      } else {
        this.shutdown(`failed to run ${cmd}: ${err.message}`);
      }
    });
    this.child.on("exit", (code, signal) =>
      this.shutdown(`agent process exited (code ${code ?? "null"}, signal ${signal ?? "none"})`),
    );
    this.child.stdin?.on("error", () => undefined);
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
    });
    const rl = createInterface({ input: this.child.stdout! });
    rl.on("line", (line) => this.handleLine(line));
  }

  onClose(listener: (error: AcpDisconnectedError) => void): void {
    this.closeListeners.push(listener);
  }

  request(method: string, params: Params, timeoutMs?: number): Promise<Params> {
    if (this.closed) return Promise.reject(new AcpDisconnectedError("connection is closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: Pending = { method, resolve, reject };
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpDisconnectedError(`${method} timed out after ${timeoutMs} ms`));
          this.close();
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Params): void {
    if (this.closed) throw new AcpDisconnectedError("connection is closed");
    this.write({ jsonrpc: "2.0", method, params });
  }

  close(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    this.shutdown("connection closed by client");
    return this.exited;
  }

  private write(message: unknown): void {
    this.child.stdin?.write(JSON.stringify(message) + "\n");
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Params;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (typeof msg.method === "string" && hasId) {
      void this.answerAgentRequest(msg.id, msg.method, msg.params);
    } else if (typeof msg.method === "string") {
      try {
        this.options.onNotification(msg.method, msg.params);
      } catch {
        // a faulty listener must not break the stream
      }
    } else if (hasId) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new AcpRpcError(msg.error.code ?? -32603, `${entry.method}: ${msg.error.message ?? "error"}`, msg.error.data),
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private async answerAgentRequest(id: unknown, method: string, params: Params): Promise<void> {
    try {
      const result = await this.options.onRequest(method, params);
      if (!this.closed) this.write({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (err) {
      const code = err instanceof AcpRpcError ? err.code : -32603;
      const message = err instanceof Error ? err.message : String(err);
      if (!this.closed) this.write({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  private shutdown(reason: string, permanent?: DevinNotFoundError): void {
    if (this.closed) return;
    this.closed = true;
    const tail = this.stderrTail.trim();
    const error = new AcpDisconnectedError(tail ? `${reason}: ${tail.split("\n").slice(-3).join(" | ")}` : reason);
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(permanent ?? error);
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(error);
  }
}
