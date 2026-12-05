import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Config } from "./config.js";
import type { Service, StatusReport } from "./service.js";

export const VERSION = "0.1.0";

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** First block: the report as JSON (without the message); second block: the last message verbatim. */
function report(r: StatusReport): CallToolResult {
  const { last_message, ...rest } = r;
  const content: CallToolResult["content"] = [{ type: "text", text: JSON.stringify(rest, null, 2) }];
  if (last_message !== null) content.push({ type: "text", text: last_message });
  return { content };
}

function failure(err: unknown): CallToolResult {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

async function guard(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return failure(err);
  }
}

export function createServer(service: Service, cfg: Config): McpServer {
  const server = new McpServer({ name: "devin-subagent", version: VERSION });
  const id = z.string().describe("Session id returned by devin_run (format devin-<hex>)");
  const tags = z.array(z.string().min(1).max(80)).max(30).optional();
  const runSchema = {
    task: z.string().describe("What Devin should do"),
    mode: z.enum(["cloud", "local"]).describe('"cloud" (devin acp --cloud) or "local" (in-process; local runs are sequential)'),
    model: z.string().optional().describe("Model for the new session; defaults to the session default"),
    repo: z.string().describe("Repository: owner/name, a git URL, or (local mode) a checkout path"),
    branch: z.string().describe(`Branch Devin works on and pushes to; must start with "${cfg.branch_prefix}"`),
    schema: z.union([z.string(), z.record(z.unknown())]).optional()
      .describe("Optional JSON Schema the last message must contain a matching JSON object for"),
    acu_cap: z.number().positive().optional().describe(`ACU cap (default ${cfg.acu_cap ?? "none"})`),
    pre_command: z.string().optional().describe('Command Devin runs first ("first run this"); the MCP does not set up the environment'),
    base_branch: z.string().min(1).optional().describe("Starting branch, resolved in the local checkout without fetching"),
    title: z.string().min(1).max(200).optional(),
    tags,
  };

  server.registerTool(
    "devin_run",
    {
      title: "Start a Devin session",
      description:
        `Starts a Devin session on a task and returns at once with id, URL, model, branch and push permission. ` +
        `The branch must start with "${cfg.branch_prefix}". Rules are appended to the task: push only to that branch, once at the end; ` +
        `the first line of the last message is SORU: or BİTTİ:. Then call devin_wait (one long call, no polling loops).`,
      inputSchema: runSchema,
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => guard(async () => json(await service.run(args))),
  );

  server.registerTool(
    "devin_run_batch",
    {
      title: "Start multiple Devin sessions",
      description: "Returns one result per task in order. Local runs are queued with stable ids and start sequentially.",
      inputSchema: { runs: z.array(z.object(runSchema)).min(1).max(30) },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => guard(async () => json({ runs: await service.runBatch(args.runs) })),
  );

  server.registerTool(
    "devin_wait_all",
    {
      title: "Wait for any of several Devin sessions",
      description: "Returns one report per distinct id in first-occurrence order on a turn outcome or timeout. Never cancels sessions. Omit terminal ids from later calls; a reported question or idle does not wake the next call again.",
      inputSchema: { ids: z.array(id).min(1).max(30), seconds: z.number().nonnegative().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guard(async () => json({ sessions: await service.waitAll(args.ids, args.seconds) })),
  );

  server.registerTool(
    "devin_events",
    {
      title: "Read Devin session events",
      description: "Returns a bounded page of event summaries in replay order. Pass next_after to read the next page.",
      inputSchema: { id, limit: z.number().int().min(1).max(50).optional(), after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guard(async () => json(await service.events(args.id, args.limit, args.after))),
  );

  server.registerTool(
    "devin_wait",
    {
      title: "Wait for a Devin session",
      description:
        "Blocks until the session status changes (or `seconds` pass) and returns it: running (with branch tip), question, idle " +
        "(turn finished without a marker; full text), done (turn finished and the last message starts with BİTTİ:), error, stopped. " +
        "The last message follows the JSON block verbatim. Disconnects are retried internally. Do not call it in a tight loop.",
      inputSchema: {
        id,
        seconds: z
          .number()
          .nonnegative()
          .optional()
          .describe(`Maximum wait in seconds (default ${cfg.wait_default_seconds}, max ${cfg.wait_max_seconds})`),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args, extra) =>
      guard(async () => {
        const token = extra?._meta?.progressToken;
        const tick =
          token === undefined
            ? undefined
            : (elapsed: number, status: string) => {
                void extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: { progressToken: token, progress: Math.round(elapsed), message: `status: ${status}` },
                  })
                  .catch(() => undefined);
              };
        return report(await service.wait(args.id, args.seconds, tick));
      }),
  );

  server.registerTool(
    "devin_status",
    {
      title: "Read a Devin session's status",
      description: "Read-only: returns the status and the last message without sending anything to the session.",
      inputSchema: { id },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guard(async () => report(await service.status(args.id))),
  );

  server.registerTool(
    "devin_message",
    {
      title: "Message a Devin session",
      description: "Sends a message to the session. An answer to a local question queues at the front if the lock is held. The session keeps its own model. Then call devin_wait.",
      inputSchema: { id, text: z.string().describe("Message text") },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    (args) => guard(async () => json(await service.message(args.id, args.text))),
  );

  server.registerTool(
    "devin_stop",
    {
      title: "Stop a Devin session",
      description: "Stops an unstarted queued run or cancels the session's current turn.",
      inputSchema: { id },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) => guard(async () => json(await service.stop(args.id))),
  );

  server.registerTool(
    "devin_list",
    {
      title: "List Devin sessions",
      description: "Lists recent sessions with a coarse status (use devin_status for the last message).",
      inputSchema: {
        mode: z.enum(["cloud", "local"]).optional().describe('Default "cloud"'),
        limit: z.number().int().positive().max(200).optional().describe("Default 20"),
        title: z.string().optional().describe("Case-insensitive title substring"),
        tags: tags.describe("Match all given tags"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guard(async () => json(await service.list(args.mode, args.limit, args))),
  );

  return server;
}
