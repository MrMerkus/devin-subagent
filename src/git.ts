import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

export type Heads = Record<string, string>;

function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "protocol.ext.allow=never", ...args],
      { cwd, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => (err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout)),
    );
  });
}

export async function localBase(cwd: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  try {
    await git(["check-ref-format", ref], cwd);
    return (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], cwd)).trim();
  } catch {
    throw new Error(`base_branch ${JSON.stringify(branch)} is not a local branch in ${cwd}; no fetch was attempted`);
  }
}

export async function createLocalBranch(cwd: string, branch: string, base: string): Promise<void> {
  await git(["branch", "--", branch, base], cwd);
}

function isDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

const SHORTHAND = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const HTTPS_URL = /^https:\/\/[A-Za-z0-9[][^\s]*$/;
const SSH_URL = /^ssh:\/\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|\[[0-9A-Fa-f:.%]+\])(?::\d+)?(?:\/[^\s]*)?$/;
const SCP_LIKE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9_][A-Za-z0-9_.-]*:[^\s-][^\s]*$/;
/** An ssh host starting with "-" is parsed by ssh as an option (e.g. `-oProxyCommand=...`). */
const DASH_SSH_HOST = /^ssh:\/\/(?:[^/]*@)?\[?-|^[^/:]*@\[?-[^/]*:/;
/** `<transport>::<address>` makes git run a remote helper (e.g. `ext::` runs a command). */
const TRANSPORT_HELPER = /^[A-Za-z0-9+.-]+::/;

/**
 * Returns why `value` is not an accepted repository, or null if it is.
 * Accepted: https://, ssh://, user@host:path, owner/name, or an existing local directory.
 */
export function repoProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return "repo is empty";
  if (v.startsWith("-")) return "repo must not start with \"-\"";
  if (/[\x00-\x1f\x7f]/.test(v)) return "repo must not contain control characters";
  if (TRANSPORT_HELPER.test(v)) return "transport-helper repositories (such as ext::) are not allowed";
  if (DASH_SSH_HOST.test(v)) return "ssh host must not start with \"-\"";
  if (HTTPS_URL.test(v) || SSH_URL.test(v) || SCP_LIKE.test(v)) return null;
  if (isDir(v)) return null;
  if (SHORTHAND.test(v)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(v)) return "only https:// and ssh:// URLs are allowed";
  return "expected https://..., ssh://..., user@host:path, owner/name, or an existing local directory";
}

function assertSafeRemote(remote: string): void {
  const problem = repoProblem(remote);
  if (problem) throw new Error(`unsafe git remote "${remote}": ${problem}`);
}

/** `owner/name` -> GitHub URL; a local checkout -> its `origin` (or the path itself); URLs as-is. */
export async function resolveRemote(repo: string): Promise<string> {
  const value = repo.trim();
  assertSafeRemote(value);
  if (isDir(value)) {
    const dir = resolvePath(value);
    let url = "";
    try {
      url = (await git(["remote", "get-url", "origin"], dir)).trim();
    } catch {
      // no origin: compare against the repository itself
    }
    if (!url) return dir;
    if (url.startsWith("-") || TRANSPORT_HELPER.test(url) || DASH_SSH_HOST.test(url)) assertSafeRemote(url);
    if (HTTPS_URL.test(url) || SSH_URL.test(url) || SCP_LIKE.test(url)) return url;
    const local = resolvePath(dir, url);
    if (isDir(local)) return local;
    throw new Error(`unsafe git remote "${url}": origin of ${dir} is not an https://, ssh://, user@host:path URL or a local directory`);
  }
  if (SHORTHAND.test(value)) return `https://github.com/${value.replace(/\.git$/, "")}.git`;
  return value;
}

export async function lsRemoteHeads(remote: string): Promise<Heads> {
  assertSafeRemote(remote);
  const out = await git(["ls-remote", "--heads", "--", remote]);
  const heads: Heads = {};
  for (const line of out.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref?.startsWith("refs/heads/")) heads[ref.slice("refs/heads/".length)] = sha;
  }
  return heads;
}

export interface BranchChange {
  branch: string;
  before: string | null;
  after: string | null;
}

export function diffHeads(before: Heads, after: Heads): BranchChange[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: BranchChange[] = [];
  for (const branch of [...names].sort()) {
    const b = before[branch] ?? null;
    const a = after[branch] ?? null;
    if (b !== a) changes.push({ branch, before: b, after: a });
  }
  return changes;
}

/**
 * Branches outside the prefix that appeared or moved during the run. They are only reported, never
 * reverted; the comparison cannot tell who pushed, so another actor is possible.
 */
export function violationsOf(changes: BranchChange[], prefix: string): string[] {
  return changes
    .filter((c) => !c.branch.startsWith(prefix) && c.after !== null)
    .map((c) => {
      const what = c.before === null ? `created at ${c.after!.slice(0, 12)}` : `moved ${c.before.slice(0, 12)} -> ${c.after!.slice(0, 12)}`;
      return `VIOLATION: branch "${c.branch}" outside the prefix "${prefix}" was ${what} during the run (possibly by another actor)`;
    });
}
