import { execFile } from "node:child_process";
import { DevinNotFoundError } from "../acp/connection.js";

/** A model name as printed by `devin models`; never starts with "-" (it is passed as `--model <name>`). */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/;

const HEADER_WORDS = new Set(["NAME", "MODEL", "MODELS", "ID"]);

/** An unindented family header in grouped output: `SWE-2 (swe-2)`. */
const FAMILY_HEADER = /^\S.*?\s\(([^()\s]+)\)\s*$/;
const TITLE_LINE = /^available models\b/i;
const ALIASES = /^aliases\s*:\s*(.*)$/i;

/**
 * Parses the output of `devin models`: a JSON list (strings or objects with id/name/value/modelId, possibly
 * under `models`), or text. Text grouped by family (as the real CLI prints it) looks like
 * `Available models (N families)`, then per family an unindented `Name (id)` header, indented model lines
 * whose first token is the model id, and indented `aliases: a, b` lines; family ids, model ids and aliases
 * are names. Other text has one model per line, the first word being the name. Bullets (`*`, `-`, `•`, `>`),
 * title and header lines (`NAME ...`, lines ending in `:`) and ANSI colors are ignored.
 */
export function parseModelList(output: string): string[] {
  const text = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
  const names: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && MODEL_NAME.test(v) && !names.includes(v)) names.push(v);
  };
  try {
    const data = JSON.parse(text);
    const list = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : null;
    if (list) {
      for (const item of list) {
        if (typeof item === "string") add(item);
        else if (item && typeof item === "object") add(item.id ?? item.modelId ?? item.value ?? item.name);
      }
      return names;
    }
  } catch {
    // not JSON
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !TITLE_LINE.test(l.trim()));
  const grouped = lines.some((l) => FAMILY_HEADER.test(l));
  const bullet = /^(?:[*•>]|-(?=\s))\s*/;
  const firstWord = (line: string) => line.split(/\s+/)[0]!.replace(/[,;]$/, "");
  for (const raw of lines) {
    const indented = /^\s/.test(raw);
    const line = raw.trim().replace(bullet, "");
    const aliases = ALIASES.exec(line);
    if (aliases) {
      for (const a of aliases[1]!.split(/[\s,]+/)) add(a);
      continue;
    }
    if (grouped && !indented) {
      const family = FAMILY_HEADER.exec(raw);
      if (family) add(family[1]);
      continue;
    }
    if (line.endsWith(":")) continue;
    const word = firstWord(line);
    if (HEADER_WORDS.has(word) || /^[-=─]+$/.test(word)) continue;
    add(word);
  }
  return names;
}

/** Runs `<devin_command> models` and returns the model names it prints. */
export function listModels(command: string[], timeoutMs = 30_000): Promise<string[]> {
  const [cmd, ...args] = command;
  return new Promise((resolve, reject) => {
    execFile(cmd!, [...args, "models"], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES") {
          reject(new DevinNotFoundError(`devin CLI not found: could not run "${cmd}" (${code}). Install the Devin CLI and log in, or set "devin_command" in the config.`));
        } else {
          reject(new Error(`\`devin models\` failed, so the model cannot be checked: ${String(stderr || err.message).trim()}`));
        }
        return;
      }
      resolve(parseModelList(String(stdout)));
    });
  });
}
