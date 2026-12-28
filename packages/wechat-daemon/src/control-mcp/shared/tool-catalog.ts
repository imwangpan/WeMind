/**
 * 控制 MCP 工具目录：集中放账号相关工具的名称、描述与输入 schema。
 * daemon 的控制 MCP 与 hub（多账号路由）都据此保持一致；账号无关的工具在 account-free-tools.ts。
 */
import { z } from "zod";

export type ControlAccountToolName =
  | "wemind_whoami"
  | "wemind_daemon_status"
  | "wemind_task_list"
  | "wemind_task_status"
  | "wemind_task_dispatch"
  | "wemind_task_inject"
  | "wemind_task_restore"
  | "wemind_task_stop"
  | "wemind_attach_file"
  | "wemind_memory_search"
  | "wemind_memory_list"
  | "wemind_memory_show"
  | "wemind_memory_save"
  | "wemind_memory_forget"
  | "wemind_memory_export";

export type ControlAccountToolDef = {
  name: ControlAccountToolName;
  title: string;
  description: string;
  shape: z.ZodRawShape;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
};

const MEMORY_SCOPE = z
  .string()
  .trim()
  .optional()
  .describe(
    "auto (default: global + current project) | all | global | project | project:<key>. Cross-project experience: scope=all.",
  );
const MEMORY_KIND = z
  .string()
  .trim()
  .optional()
  .describe("preference | rule | fact | profile | reference | procedure | episode");
const MEMORY_STATUS = z
  .string()
  .trim()
  .optional()
  .describe("Default active for search; list default active,candidate. Comma-separated or all.");
const MEMORY_CWD = z
  .string()
  .trim()
  .optional()
  .describe(
    "Project directory used to resolve auto/project scope. Pass the current workspace path when available.",
  );

export const CONTROL_ACCOUNT_TOOLS: readonly ControlAccountToolDef[] = [
  {
    name: "wemind_whoami",
    title: "Know which WeMind task you are",
    description:
      "Return which WeMind task this MCP session belongs to: from_task_id, can_dispatch, owner and source.",
    shape: {},
  },
  {
    name: "wemind_daemon_status",
    title: "WeMind daemon status",
    description:
      "Read the local WeMind daemon status: version, pid, owner, data directory, and task counts. Use this first to check whether the daemon is reachable.",
    shape: {},
  },
  {
    name: "wemind_task_list",
    title: "List WeMind tasks",
    description:
      "List the tasks owned by this WeMind account. Shows task id, goal summary, agent, status, turns, working directory, and the most recent output.",
    shape: {},
  },
  {
    name: "wemind_task_status",
    title: "Get one WeMind task",
    description:
      "Read one task by id. Returns its goal summary, status, agent, turns, working directory, and recent output.",
    shape: {
      task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
    },
  },
  {
    name: "wemind_task_dispatch",
    title: "Dispatch a WeMind background task",
    description:
      "Start a WeMind background task with the worker agent. Write a self-contained instruction: the worker does not see the current chat.",
    shape: {
      instruction: z
        .string()
        .trim()
        .min(1)
        .describe("Self-contained task instruction for the worker agent (max 4000 characters)."),
      context: z
        .string()
        .trim()
        .max(4000)
        .optional()
        .describe("Optional background the worker needs from this chat; keep it short."),
      agent: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional worker agent name; defaults to the configured worker."),
      cwd: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional absolute working directory. Must already exist."),
    },
  },
  {
    name: "wemind_task_inject",
    title: "Send a reply into a WeMind task",
    description:
      "Send text into an existing task. Use this to continue a task without waiting for the user to type in WeChat.",
    shape: {
      task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
      text: z.string().trim().min(1).describe("Reply text for the task (max 16000 characters)."),
      expects_reply: z
        .boolean()
        .optional()
        .describe("Ask the target to reply explicitly with task-reply."),
      from_task_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Only for config-file workers that cannot receive WEMIND_TASK_ID."),
    },
  },
  {
    name: "wemind_task_restore",
    title: "Restore an ended WeMind task",
    description:
      "Restore a previously ended task from chat history. Pass task_id to reconnect its original agent session directly.",
    shape: {
      task_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Ended task id to restore. Omit with query (or alone) to list candidates."),
      query: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Keyword to search ended tasks; only lists candidates, never restores."),
      requestId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Idempotency key for retrying the same restore request."),
    },
  },
  {
    name: "wemind_task_stop",
    title: "Stop a WeMind task",
    description:
      'Stop one task, or all running tasks with task_id="all". A running task is killed; a task waiting for a reply is kept for reuse by the pool.',
    shape: {
      task_id: z
        .union([z.number().int().positive(), z.literal("all")])
        .optional()
        .describe('Task id, or the string "all".'),
    },
  },
  {
    name: "wemind_attach_file",
    title: "Attach a file, image or video to the current reply",
    description:
      "Stage a local file/image/video to be sent with your final reply for this turn. This only stages; nothing is sent until the turn finishes.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    shape: {
      source: z
        .string()
        .trim()
        .min(1)
        .describe("Local absolute/relative path, file:// URL, or http(s) URL."),
      kind: z
        .enum(["auto", "image", "file", "video"])
        .optional()
        .describe("auto (default) classifies by extension/content type."),
      from_task_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Only for config-file workers without a task id header."),
    },
  },
  {
    name: "wemind_memory_search",
    title: "Search WeMind long-term memory",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description:
      'Search this account\'s long-term memory. Default scope="auto" = global + current project; use scope="all" to find experience from other projects.',
    shape: {
      query: z.string().trim().min(1).describe("Keywords to search."),
      scope: MEMORY_SCOPE,
      kind: MEMORY_KIND,
      status: MEMORY_STATUS,
      limit: z.number().int().min(1).max(30).optional().describe("Default 10, max 30."),
      cwd: MEMORY_CWD,
    },
  },
  {
    name: "wemind_memory_list",
    title: "List WeMind long-term memories",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description:
      'List memories for "你还记得什么/查看记忆" requests. Defaults to active + candidate, limit 50 (max 200).',
    shape: {
      scope: MEMORY_SCOPE,
      kind: MEMORY_KIND,
      status: MEMORY_STATUS,
      limit: z.number().int().min(1).max(200).optional(),
      cwd: MEMORY_CWD,
    },
  },
  {
    name: "wemind_memory_show",
    title: "Show one WeMind memory with evidence",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description: "Show full text, why, status, version and source quotes for one memory id.",
    shape: { id: z.string().trim().min(1) },
  },
  {
    name: "wemind_memory_save",
    title: "Save or replace a WeMind long-term memory",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    description:
      "Save one durable memory. Requires text + kind + why + quote (user's original words or chat excerpt).",
    shape: {
      text: z.string().trim().min(4).describe("One self-contained memory sentence."),
      kind: z.enum(["preference", "rule", "fact", "profile", "reference", "procedure", "episode"]),
      scope: MEMORY_SCOPE,
      why: z.string().trim().min(4).describe("Why this is worth remembering."),
      quote: z.string().trim().min(1).describe("Verbatim user words or chat excerpt as evidence."),
      confirmed: z
        .boolean()
        .optional()
        .describe("True only if user explicitly asked/confirmed to remember."),
      replaces: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Old memory id to supersede atomically."),
      turn_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional chat turn id; the server derives session_id and source time from it."),
      cwd: MEMORY_CWD,
    },
  },
  {
    name: "wemind_memory_forget",
    title: "Archive a WeMind long-term memory",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    description:
      "Soft-delete: mark memory archived (kept in version history and reversible via CLI rollback).",
    shape: {
      id: z.string().trim().min(1),
      reason: z.string().trim().min(1).optional(),
    },
  },
  {
    name: "wemind_memory_export",
    title: "Export WeMind memories to a file",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    description:
      "Write a read-only export into the account memory/export directory (no arbitrary path allowed).",
    shape: {
      format: z.enum(["md", "json", "jsonl"]).optional().describe("Default md."),
      scope: MEMORY_SCOPE,
      status: MEMORY_STATUS,
      kind: MEMORY_KIND,
      include_history: z.boolean().optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      inline: z
        .boolean()
        .optional()
        .describe("When <= 64KB, also return exported text in structured data."),
      cwd: MEMORY_CWD,
    },
  },
];

export const CONTROL_ACCOUNT_TOOL_NAMES = new Set<string>(CONTROL_ACCOUNT_TOOLS.map((t) => t.name));

export const ACCOUNT_ARG_SHAPE = {
  account: z.string().trim().min(1).optional().describe("账号 key 或 label；省略用默认账号。"),
} satisfies z.ZodRawShape;
