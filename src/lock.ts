import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, readFileSync, rmdirSync, statSync, unlinkSync, writeSync, closeSync } from "node:fs";
import { dirname } from "node:path";

export interface Lock {
  release(): void;
}

export class LockBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockBusyError";
  }
}

/**
 * Non-blocking exclusive lock. Uses flock(1) when available: a child process holds the
 * lock while its stdin is open, so the lock is released even if this process dies.
 * Falls back to an O_EXCL pid file when flock(1) is missing (e.g. macOS).
 */
export async function acquireLock(path: string, owner: string): Promise<Lock> {
  mkdirSync(dirname(path), { recursive: true });
  try {
    const lock = await flockLock(path);
    writeLockOwner(path, owner);
    return lock;
  } catch (err) {
    if (err instanceof LockBusyError) throw new LockBusyError(`${err.message}${holderSuffix(path)}`);
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return pidFileLock(path + ".pid", owner);
}

function holderSuffix(path: string): string {
  try {
    const holder = readFileSync(path + ".owner", "utf8").trim();
    return holder ? ` (held by ${holder})` : "";
  } catch {
    return "";
  }
}

function flockLock(path: string): Promise<Lock> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn("flock", ["-n", "-E", "75", path, "sh", "-c", "echo locked; exec cat >/dev/null"], {
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let settled = false;
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(code === 75 ? new LockBusyError("another local Devin run is in progress") : new Error(`flock exited with ${code}`));
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdout?.once("data", () => {
      if (settled) return;
      settled = true;
      child.unref();
      (child.stdout as unknown as { unref?: () => void })?.unref?.();
      (child.stdin as unknown as { unref?: () => void })?.unref?.();
      resolve({
        release: () => {
          child.stdin?.end();
          child.kill();
        },
      });
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidFileLock(path: string, owner: string): Lock {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, `${process.pid} ${owner}\n`);
      closeSync(fd);
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          try {
            unlinkSync(path);
          } catch {
            // already gone
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const [pidText, holder] = readFileSync(path, "utf8").trim().split(" ");
      const pid = Number(pidText);
      if (pid && pid !== process.pid && !alive(pid)) {
        unlinkSync(path);
        continue;
      }
      throw new LockBusyError(`another local Devin run is in progress${holder ? ` (held by ${holder})` : ""}`);
    }
  }
  throw new LockBusyError("another local Devin run is in progress");
}

export function writeLockOwner(path: string, owner: string): void {
  try {
    const fd = openSync(path + ".owner", "w");
    writeSync(fd, owner + "\n");
    closeSync(fd);
  } catch {
    // informational only
  }
}

/**
 * Runs `fn` while holding a short-lived lock (a `<path>.lock` directory), for read-modify-write of
 * shared state files. Waits up to `timeoutMs`; a lock older than `staleMs` is taken over.
 */
export function withFileLockSync<T>(path: string, fn: () => T, timeoutMs = 10_000, staleMs = 30_000): T {
  const dir = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(dir).mtimeMs > staleMs) rmdirSync(dir);
      } catch {
        // released meanwhile
      }
      if (Date.now() - started > timeoutMs) throw new LockBusyError(`timed out waiting for ${dir}`);
      Atomics.wait(pause, 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmdirSync(dir);
    } catch {
      // already gone
    }
  }
}
