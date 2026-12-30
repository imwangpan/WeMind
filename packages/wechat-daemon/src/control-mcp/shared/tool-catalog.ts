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
  | "wemind_task_handoff"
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
  /** worker 会话使用不同说明时填这里（目前只有 wemind_task_list）。 */
  workerDescription?: string;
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
      "Return which WeMind task this MCP session belongs to: from_task_id (same as ControlToolDeps.fromTaskId), can_dispatch, owner and source. from_task_id is null when this MCP server has no task id (for example a config-file worker sharing one MCP process); in that case read your task id from the first task prompt (你的任务编号是 #N). Use it before replying to a collaboration message if you forgot your own id; CLI equivalent: wemind task-whoami --json (also checks the parent process chain).",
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
      "List the tasks owned by this WeMind account. Shows task id, goal summary, agent, status, turns, working directory, and the most recent output. Use it before dispatching or stopping a task. CLI equivalent: wemind task-list --json.",
    workerDescription:
      "List the tasks owned by this WeMind account. Shows task id, goal summary, agent, status, turns, working directory, and the most recent output. Use it before sending a message to another task. CLI equivalent: wemind task-list --json.",
    shape: {},
  },
  {
    name: "wemind_task_status",
    title: "Get one WeMind task",
    description:
      "Read one task by id. Returns its goal summary, status, agent, turns, working directory, and recent output. Use it to check whether a task is still running, waiting for a reply, or interrupted. CLI equivalent: wemind task-show <id> --json.",
    shape: {
      task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
    },
  },
  {
    name: "wemind_task_dispatch",
    title: "Dispatch a WeMind background task",
    description:
      'Start a WeMind background task with the worker agent. Write a self-contained instruction: the worker does not see the current chat; pass context for the part it needs. This task survives the current turn, appears in wemind_task_list as #N, and has a 10-second reject window. It is different from a temporary subtask you may run inside the current turn (if your agent supports one): that temporary subtask does not create a WeMind #N task. In a brain turn, copy the block under the MUST_SEND_VERBATIM marker into your final reply; the daemon does not send a separate dispatch notification. CLI equivalent: wemind task "…" --json.',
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
      'Send text into an existing task. A task waiting for the user\'s reply gets it immediately; a task still running gets it steered into the current turn when the agent supports it, otherwise queues it in order for the next prompt; an interrupted task resumes from it. Use this to continue a task without waiting for the user to type in WeChat. This is the same action as CLI `wemind task-reply <id> "…" --from <your id> --json`.',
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
      'Restore a previously ended task from chat history. Pass task_id to reconnect its original agent session directly: it appears again with status "等你回复" and does not run until you send it a message. Omit task_id or pass query to list matching ended tasks (candidates only, never auto-picks); then call again with the chosen task_id. Ended tasks are removed from wemind_task_list, so this is the way back. CLI equivalent: wemind task-restore <id|keyword>.',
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
    name: "wemind_task_handoff",
    title: "Hand a local agent session to WeMind",
    description:
      'Hand the current local agent session to WeMind so the user can continue it on their phone or in WeChat. Trigger whenever the user in a local coding agent asks to move, transfer, hand off, convert or continue the current session/task on their phone, in WeChat or in WeMind — for example 「转到手机继续」「转为手机任务」「转为 WeMind 任务」「转为微信任务」「转到微信任务」「我去微信接着做」「手机上继续」「把这个任务转到微信」. Call it yourself — the user should not need to look up a session id or run a command. Pass cwd (current workspace) and agent (your own agent name: pi, claude-code, codex, opencode); session_id can be omitted and is looked up from the latest local session for that agent + cwd (pass session_id explicitly if you know it, e.g. pi shell $PI_SESSION_ID). The task is added as "等你回复" without auto-running; a running/pending task on the same agent+session is rejected, while an existing waiting, on_computer or interrupted task with the same session reuses its task id (a waiting task is updated in place). This tool only hands off the session record; it cannot close your process. After it succeeds, stop working on this session immediately, do not edit files or continue the task locally, do not try to kill yourself, and tell the user to close this local session (or stop sending messages here), then continue in WeChat by sending a message starting with #N. CLI equivalent: wemind task-handoff <session-id> [--agent <name>] [--cwd <dir>] [--summary <text>].',
    shape: {
      session_id: z
        .string()
        .trim()
        .min(1)
        .max(512)
        .optional()
        .describe(
          "Agent session id to continue in WeMind. Optional: omit to find the latest local session by agent + cwd (use pi shell $PI_SESSION_ID when available).",
        ),
      agent: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Local agent name that owns the session (e.g. pi, claude-code, codex, opencode); required when session_id is omitted; defaults to the worker agent otherwise.",
        ),
      cwd: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Working directory of the session (required when session_id is omitted)."),
      summary: z.string().trim().min(1).max(2000).optional().describe("Short task summary."),
      requestId: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Idempotency key for retrying the same handoff request."),
    },
  },
  {
    name: "wemind_task_stop",
    title: "Stop a WeMind task",
    description:
      'Stop one task, or all running tasks with task_id="all". A running task is killed; a task waiting for a reply is kept for reuse by the pool. Omit task_id to stop the only running task. CLI equivalent: wemind task-stop <id> --json.',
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
      'Stage a local file/image/video (absolute path, path relative to the current turn cwd, file://, or http(s) URL) to be sent with your final reply for this turn. This only stages: nothing is sent until the turn finishes, and staged attachments are discarded if the turn fails or is stopped (the reply notes how many were dropped). Images support up to 25 MB (local and remote); files/videos support up to 200 MB. Up to 20 attachments and 500 MB total per turn. Do NOT use Markdown links to send media. In a worker session that has no task id header, pass from_task_id (the "你的任务编号是 #N" line).',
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
      'Search this account\'s long-term memory. Default scope="auto" = global + current project; use scope="all" to find experience from other projects. Returns active memories by default. Pass cwd (workspace path) when known. CLI equivalent: `wemind memory search <query>`.',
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
      'List memories for "你还记得什么/查看记忆" requests. Defaults to active + candidate, limit 50 (max 200). For a short WeChat reply show at most 20 / ~1500 chars and suggest export for the rest.',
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
      "Save one durable memory. Requires text + kind + why + quote (user's original words or chat excerpt). Use confirmed=true ONLY when the user explicitly said to remember / confirmed saving; otherwise omit it and the memory becomes a candidate pending weekly review. If a similar memory should be replaced, pass replaces=<id> after listing/searching. Duplicate text returns the existing id. Never record user_id.",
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
      "Soft-delete: mark memory archived (kept in version history and reversible via CLI rollback). Use when the user says to forget it. Physical purge is CLI-only (`wemind memory purge <id> --yes`) and the Agent must not run purge.",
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
      'Write a read-only export into the account memory/export directory (no arbitrary path allowed). Returns path, bytes and count; then send it to the user with wemind_attach_file(source=path, kind="file"). Default markdown includes active + candidate, no full history; use include_history only for backups. Avoid sending more than one export file per user request.',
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

/** 派发、恢复、结束只允许 brain；worker 和外部客户端都不能用。 */
export const BRAIN_ONLY_TOOL_NAMES = new Set<ControlAccountToolName>([
  "wemind_task_dispatch",
  "wemind_task_restore",
  "wemind_task_stop",
]);

/** 移交会话允许 brain 和外部本地 Agent（用户从电脑转到手机）；worker 不能调用。 */
export function controlToolAllowedForSource(
  name: ControlAccountToolName,
  source: "brain" | "worker" | "external",
): boolean {
  if (source === "brain") return true;
  if (name === "wemind_task_handoff") return source === "external";
  return !BRAIN_ONLY_TOOL_NAMES.has(name);
}

const CONTROL_ACCOUNT_TOOL_BY_NAME = new Map<ControlAccountToolName, ControlAccountToolDef>(
  CONTROL_ACCOUNT_TOOLS.map((tool) => [tool.name, tool]),
);

/** 按名字取工具定义；daemon 的 MCP server 与 hub 路由共用这一份。 */
export function controlToolDef(name: ControlAccountToolName): ControlAccountToolDef {
  const def = CONTROL_ACCOUNT_TOOL_BY_NAME.get(name);
  if (!def) throw new Error(`未知的控制 MCP 工具：${name}`);
  return def;
}

/**
 * 生成 MCP server 注册所需的元数据与输入 schema。
 * 默认沿用 MCP SDK 的默认行为（忽略多余字段）；只有 wemind_attach_file 历史上就是 strict，
 * 为避免旧客户端带多余参数从「被忽略」变成「报错」，不要把 strict 扩散到其它工具。
 */
export function controlToolRegistration(
  name: ControlAccountToolName,
  opts: { worker?: boolean; strict?: boolean } = {},
): {
  title: string;
  description: string;
  annotations?: ControlAccountToolDef["annotations"];
  inputSchema: z.ZodObject<z.ZodRawShape>;
} {
  const def = controlToolDef(name);
  const schema = z.object(def.shape);
  return {
    title: def.title,
    description: opts.worker ? (def.workerDescription ?? def.description) : def.description,
    ...(def.annotations ? { annotations: def.annotations } : {}),
    inputSchema: opts.strict ? schema.strict() : schema,
  };
}

export const ACCOUNT_ARG_SHAPE = {
  account: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("账号 key 或 label；外部客户端省略用默认账号；role=brain/worker 时必须传。"),
} satisfies z.ZodRawShape;
