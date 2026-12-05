import { repoProblem } from "./git.js";
import { DONE_MARKER, QUESTION_MARKER } from "./status.js";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const INVALID_REF = /(^[./-])|(\.\.)|([\x00-\x20~^:?*[\\\x7f])|(@\{)|(\/\/)|([./]$)|(\.lock$)|(\/\.)/;

export function validateRunInput(input: { repo?: string; branch?: string; task?: string }, prefix: string): void {
  if (!input.task || !input.task.trim()) throw new ValidationError("task is required");
  if (!input.repo || !input.repo.trim()) throw new ValidationError("repo is required");
  if (!input.branch || !input.branch.trim()) throw new ValidationError("branch is required");
  const repoError = repoProblem(input.repo);
  if (repoError) throw new ValidationError(`repo "${input.repo.trim()}" is rejected: ${repoError}`);
  const branch = input.branch.trim();
  if (!branch.startsWith(prefix) || branch.length <= prefix.length) {
    throw new ValidationError(`branch "${branch}" is rejected: it must start with the prefix "${prefix}" (e.g. "${prefix}my-task")`);
  }
  if (INVALID_REF.test(branch)) throw new ValidationError(`branch "${branch}" is not a valid git branch name`);
}

export interface TaskInput {
  task: string;
  repo: string;
  branch: string;
  base?: { branch: string; commit: string; created: boolean };
  schema?: unknown;
  preCommand?: string;
  extraRules?: string[];
}

export function pushRule(branch: string): string {
  return `Push only to your own branch \`${branch}\`, and only once, at the end of the work. Never push to any other branch, never force-push, never merge.`;
}

export const MARKER_RULE = `The first line of your last message must be \`${QUESTION_MARKER}\` (you are blocked and need an answer) or \`${DONE_MARKER}\` (the work is finished).`;

export function buildTask(input: TaskInput): string {
  const parts: string[] = [];
  if (input.preCommand && input.preCommand.trim()) {
    parts.push(`First run this command, before anything else:\n\n\`\`\`sh\n${input.preCommand.trim()}\n\`\`\``);
  }
  parts.push(input.task.trim());
  const rules = [
    input.base
      ? `Repository: ${input.repo}. Before editing, work on \`${input.branch}\` based on \`${input.base.branch}\` at commit \`${input.base.commit}\`. ${input.base.created ? "The branch has already been created; switch to it." : "Create the branch at that exact commit; if the base is unavailable or the work branch already exists, stop and report the error. Do not use another base."}`
      : `Repository: ${input.repo}. Work on the branch \`${input.branch}\` (create it if it does not exist).`,
    pushRule(input.branch),
    MARKER_RULE,
  ];
  if (input.schema !== undefined && input.schema !== null && input.schema !== "") {
    const schemaText = typeof input.schema === "string" ? input.schema : JSON.stringify(input.schema, null, 2);
    rules.push(`After the first line, your last message must contain one JSON object matching this JSON Schema:\n\n\`\`\`json\n${schemaText}\n\`\`\``);
  }
  for (const rule of input.extraRules ?? []) if (rule.trim()) rules.push(rule.trim());
  parts.push(`---\nRules (added by devin-subagent):\n${rules.map((r) => `- ${r}`).join("\n")}`);
  return parts.join("\n\n");
}

export function buildFollowUp(text: string, branch: string | null): string {
  const rules = branch ? `${pushRule(branch)} ${MARKER_RULE}` : MARKER_RULE;
  return `${text.trim()}\n\n---\nReminder (added by devin-subagent): ${rules}`;
}
