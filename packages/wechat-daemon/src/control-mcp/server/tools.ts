import fs from "node:fs";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  dispatchTask,
  findRecipientTask,
  injectTask,
  listTasks,
  renderTaskList,
  stopTask,
  taskNotFoundMessage,
  type Task,
} from "../../tasks/task-manager.js";
import { statusLabel } from "../../tasks/task-table.js";
import { brainUsageOf } from "../../acp/brain-acp.js";
import { getAgent } from "../../agents/agent-slot.js";
import {
  builtinDefinitionNames,
  findAgentDefinition,
  findAgentDefinitionSource,
  findBrokenAgentDefinition,
  getAgentRegistry,
} from "../../agents/agent-registry.js";
import { presetAvailable } from "../../agents/brain-agents.js";
import { agentsDir } from "../../agents/agent-paths.js";
import {
  formatAgentDefinitionProblems,
  validateAgentDefinition,
} from "../../agents/agent-definition.js";
import { agentGuideJson, agentGuideText } from "../../agents/agent-guide.js";
import { agentSpecJson, agentSpecMarkdown } from "../../agents/agent-spec.js";
import { cliCommand } from "../../cli/cli-invocation.js";
import { formatUsage } from "../../shared/usage.js";
import type { LeveledLog } from "../../shared/io/leveled-log.js";
import type { TaskDelegation } from "../../daemon/task-delegation.js";
import { CONTROL_MCP_GUIDE, WORKER_CONTROL_MCP_GUIDE } from "../shared/instructions.js";
import { randomUUID } from "node:crypto";
import type { AttachFileResult, ControlSource } from "../shared/protocol.js";
import type { AttachFileContext } from "../../daemon/turn/attach-file.js";
import { handleTaskApi } from "./task-api.js";
import { registerMemoryTools } from "./memory-tools.js";

export type ControlToolDeps = {
  owner: string;
  dataDir: string;
  version: string;
  log: LeveledLog;
  source: ControlSource;
  /** 来自 worker 控制 MCP 的任务编号；外部/brain 通常没有。 */
  fromTaskId?: number;
  /** 当前 brain 回合里的 brain 主动派活（10 秒拒绝窗）；外部 MCP 不传。 */
  delegation?: TaskDelegation;
  /** 工具调用是否发生在 brain 的当前回合；是则把 dispatch 转成 pending。 */
  isBrainTurn?: () => boolean;
  /** 账号设置是否允许 brain 自动派活（delegation: auto）。 */
  delegationEnabled?: () => boolean;
  /** 结束任务后清理与它绑定的收件人指针和暂存附件；返回丢弃的附件数。 */
  onTaskStopped?: (id: number | "all" | undefined) => number;
  /** 暂存本轮要随最终回复发出的附件（wemind_attach_file）。 */
  attachFile?: (ctx: AttachFileContext, input: unknown) => Promise<AttachFileResult>;
  /** 当前会话/任务的工作目录，供记忆工具解析项目作用域。 */
  memoryCwd?: string | (() => string | undefined);
  /** 记忆写入开关（账号 memory.enabled）；可传 getter 实时读取。只读查询/导出不受影响。 */
  memoryEnabled?: boolean | (() => boolean);
};

const INSTRUCTION_MAX = 4_000;
const MESSAGE_MAX = 16_000;
const LAST_OUTPUT_MAX = 2_000;

function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function structuredResult(text: string, data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      schemaVersion: 1,
      ok: !isError,
      ...(isError ? { error: data } : { data }),
    },
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(code: string, message: string, text = message) {
  return structuredResult(text, { code, message, retryable: false }, true);
}

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function clip(text: string | undefined, max = LAST_OUTPUT_MAX): string | undefined {
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function taskView(t: Task) {
  return {
    id: t.id,
    agent: t.agent,
    status: t.status,
    status_label: statusLabel(t.status),
    turns: t.turns,
    started_at: t.startedAt || null,
    cwd: t.cwd ?? null,
    origin: t.origin ?? null,
    ...(t.sessionId ? { session_id: t.sessionId } : {}),
    last_output: clip(t.lastOutput),
    ...(t.summary ? { summary: t.summary } : {}),
    queued_messages: t.pendingInjects?.length ?? 0,
    usage: t.usage ?? null,
    usage_label: t.usage ? formatUsage(t.usage) : null,
  };
}

function cwdProblem(cwd: string | undefined): string | null {
  if (!cwd) return null;
  if (cwd.startsWith("\\\\") || cwd.startsWith("//")) return "工作目录不能是网络路径（UNC）。";
  if (!path.isAbsolute(cwd)) return "工作目录必须是绝对路径。";
  try {
    const real = fs.realpathSync(cwd);
    if (real.startsWith("\\\\") || real.startsWith("//")) {
      return "工作目录不能是网络路径（UNC）。";
    }
    if (!fs.statSync(real).isDirectory()) return "工作目录不是文件夹。";
  } catch {
    return "工作目录不存在。";
  }
  return null;
}

export function registerControlTools(server: McpServer, deps: ControlToolDeps): void {
  const { owner } = deps;
  const isWorker = deps.source === "worker";

  server.registerTool(
    "wemind_help",
    {
      title: "WeMind control MCP help",
      description:
        "Show how to use and configure this WeMind control MCP server: prerequisites, tool list, delegation workflow, and client configuration.",
      inputSchema: z.object({}),
    },
    async () => textResult(isWorker ? WORKER_CONTROL_MCP_GUIDE : CONTROL_MCP_GUIDE),
  );

  server.registerTool(
    "wemind_whoami",
    {
      title: "Know which WeMind task you are",
      description:
        "Return which WeMind task this MCP session belongs to: from_task_id (same as ControlToolDeps.fromTaskId), can_dispatch, owner and source. from_task_id is null when this MCP server has no task id (for example a config-file worker sharing one MCP process); in that case read your task id from the first task prompt (你的任务编号是 #N). Use it before replying to a collaboration message if you forgot your own id; CLI equivalent: wemind task-whoami --json (also checks the parent process chain).",
      inputSchema: z.object({}),
    },
    async () => {
      const taskId = deps.fromTaskId ?? null;
      const data = {
        from_task_id: taskId,
        can_dispatch: !isWorker,
        owner,
        source: deps.source,
      };
      const role = isWorker
        ? "Worker role: this MCP lets you read and message existing background tasks; you cannot dispatch or stop tasks."
        : "You can read, dispatch, message and stop background tasks.";
      const text =
        taskId === null
          ? `你在 WeMind 里没有任务编号（source: ${deps.source}）。${role}${isWorker ? "\n配置型 worker 的 MCP 进程没有任务编号：从首轮任务提示里的「你的任务编号是 #N」读编号，或跑 CLI wemind task-whoami --json。" : ""}\n${jsonText(data)}`
          : `你是 WeMind 任务 #${taskId}（owner ${owner}）。${role}\n${jsonText(data)}`;
      return structuredResult(text, data);
    },
  );

  server.registerTool(
    "wemind_daemon_status",
    {
      title: "WeMind daemon status",
      description:
        "Read the local WeMind daemon status: version, pid, owner, data directory, and task counts. Use this first to check whether the daemon is reachable.",
      inputSchema: z.object({}),
    },
    async () => {
      const tasks = listTasks(owner);
      const brainUsage = brainUsageOf(owner);
      const counts = {
        pending: tasks.filter((t) => t.status === "pending").length,
        running: tasks.filter((t) => t.status === "running").length,
        waiting: tasks.filter((t) => t.status === "waiting").length,
        interrupted: tasks.filter((t) => t.status === "interrupted").length,
        on_computer: tasks.filter((t) => t.status === "on_computer").length,
        total: tasks.length,
      };
      const status = {
        ok: true,
        version: deps.version,
        pid: process.pid,
        owner,
        data_dir: deps.dataDir,
        brain: {
          agent: getAgent("brain").name,
          usage: brainUsage ?? null,
          usage_label: brainUsage ? formatUsage(brainUsage) : null,
        },
        tasks: counts,
      };
      return structuredResult(jsonText(status), status);
    },
  );

  server.registerTool(
    "wemind_agent_guide",
    {
      title: "WeMind agent onboarding guide",
      description:
        "Read the local guide for wiring an ACP agent into WeMind: field contract, probe, validate, install and verify commands, with this machine's command prefix. Use it first when the user asks to connect an agent.",
      inputSchema: z.object({
        format: z
          .enum(["text", "json"])
          .optional()
          .describe("json returns the same guide structured."),
      }),
    },
    async ({ format }) => {
      const cli = cliCommand();
      if (format === "json") {
        const data = agentGuideJson(cli);
        return structuredResult(jsonText(data), data);
      }
      return textResult(agentGuideText(cli));
    },
  );

  server.registerTool(
    "wemind_agent_spec",
    {
      title: "WeMind agent definition spec",
      description:
        "Read the agent definition field contract (the same source `agent spec` prints): every field, constraints, adapter hooks and commands. Unknown fields are rejected, so read this before writing a definition.",
      inputSchema: z.object({
        format: z
          .enum(["markdown", "json"])
          .optional()
          .describe("json returns the spec plus JSON Schema."),
      }),
    },
    async ({ format }) => {
      const cli = cliCommand();
      if (format === "json") {
        const data = agentSpecJson(cli);
        return structuredResult(jsonText(data), data);
      }
      return textResult(agentSpecMarkdown(cli));
    },
  );

  server.registerTool(
    "wemind_agent_list",
    {
      title: "List WeMind agents",
      description:
        "List agent definitions on this machine: builtin, local or package source, availability, and the last probe record. Use it to discover existing names before adding a definition.",
      inputSchema: z.object({}),
    },
    async () => {
      const dir = agentsDir();
      const registry = getAgentRegistry();
      const builtin = builtinDefinitionNames();
      const names = [
        ...builtin,
        ...Object.keys(registry.definitions)
          .filter((n) => !builtin.includes(n))
          .sort(),
        ...Object.keys(registry.broken).filter((n) => !builtin.includes(n)),
      ];
      const agents = names.map((name) => {
        const source = findAgentDefinitionSource(name);
        const broken = findBrokenAgentDefinition(name);
        const def = findAgentDefinition(name);
        const kind = !source || source.kind === "builtin" ? "builtin" : source.kind;
        return {
          name,
          source: kind,
          file: kind === "builtin" ? null : (source?.file ?? null),
          available: broken ? false : presetAvailable(name),
          broken: broken ? formatAgentDefinitionProblems(broken.problems) : [],
          probe: def?.probe ?? null,
        };
      });
      const lines = [`定义目录：${dir}${fs.existsSync(dir) ? "" : "（不存在）"}`, ""];
      for (const a of agents) {
        const tag = a.source === "package" ? "数据包" : a.source === "local" ? "本机" : "内置";
        const probeText = a.probe
          ? `${a.probe.at}${a.probe.agentVersion ? `（agent ${a.probe.agentVersion}）` : ""}`
          : "（未探测）";
        lines.push(
          `${a.name}  ${tag}  ${a.available ? "✅" : "❌"}  ${probeText}${a.broken.length ? `  损坏：${a.broken[0]}` : ""}`,
        );
      }
      lines.push("", `接入步骤：${cliCommand()} agent guide`);
      const data = { definition_dir: dir, agents };
      return structuredResult(`${lines.join("\n")}\n\n${jsonText(data)}`, data);
    },
  );

  server.registerTool(
    "wemind_agent_check",
    {
      title: "Validate an agent definition (no spawn)",
      description:
        "Validate one agent definition against the schema without starting the agent process: unknown fields, types, versions and cross-field requirements are all reported at once. Only checks the file — a real handshake still needs `agent check <name>` in a shell.",
      inputSchema: z.object({
        target: z
          .string()
          .min(1)
          .describe("Agent name (installed definition) or a path to a .json definition file."),
      }),
    },
    async ({ target }) => {
      const looksLikeFile =
        /\.json$/i.test(target) || target.includes("/") || target.includes("\\");
      let file: string | null = null;
      if (looksLikeFile) file = path.resolve(target);
      else {
        const broken = findBrokenAgentDefinition(target);
        if (broken) {
          const data = {
            ok: false,
            target,
            file: broken.file,
            problems: formatAgentDefinitionProblems(broken.problems),
          };
          return structuredResult(jsonText(data), data, true);
        }
        file = findAgentDefinitionSource(target)?.file ?? null;
        if (!file) {
          const data = {
            ok: false,
            target,
            code: "agent_not_found",
            message: `没有名为 ${target} 的定义。`,
          };
          return structuredResult(jsonText(data), data, true);
        }
      }
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e) {
        const data = { ok: false, target, file, problems: [`读取/解析失败：${String(e)}`] };
        return structuredResult(jsonText(data), data, true);
      }
      const result = validateAgentDefinition(raw);
      const problems = result.ok ? [] : formatAgentDefinitionProblems(result.problems);
      const data = { ok: result.ok, target, file, problems };
      return structuredResult(jsonText(data), data, !result.ok);
    },
  );

  server.registerTool(
    "wemind_task_list",
    {
      title: "List WeMind tasks",
      description: isWorker
        ? "List the tasks owned by this WeMind account. Shows task id, goal summary, agent, status, turns, working directory, and the most recent output. Use it before sending a message to another task. CLI equivalent: wemind task-list --json."
        : "List the tasks owned by this WeMind account. Shows task id, goal summary, agent, status, turns, working directory, and the most recent output. Use it before dispatching or stopping a task. CLI equivalent: wemind task-list --json.",
      inputSchema: z.object({}),
    },
    async () => {
      const tasks = listTasks(owner);
      const data = { tasks: tasks.map(taskView) };
      if (!tasks.length) return structuredResult("（没有任务）\n\n" + jsonText(data), data);
      return structuredResult(`${renderTaskList(owner)}\n\n${jsonText(data)}`, data);
    },
  );

  server.registerTool(
    "wemind_task_status",
    {
      title: "Get one WeMind task",
      description:
        "Read one task by id. Returns its goal summary, status, agent, turns, working directory, and recent output. Use it to check whether a task is still running, waiting for a reply, or interrupted. CLI equivalent: wemind task-show <id> --json.",
      inputSchema: z.object({
        task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
      }),
    },
    async ({ task_id }) => {
      const task = findRecipientTask(owner, task_id);
      if (!task) {
        const message = taskNotFoundMessage(owner, task_id);
        return structuredResult(
          message,
          { code: "task_not_found", message, retryable: false },
          true,
        );
      }
      const data = { task: taskView(task) };
      return structuredResult(jsonText(data), data);
    },
  );

  if (!isWorker) {
    server.registerTool(
      "wemind_task_dispatch",
      {
        title: "Dispatch a WeMind background task",
        description:
          'Start a WeMind background task with the worker agent. Write a self-contained instruction: the worker does not see the current chat; pass context for the part it needs. This task survives the current turn, appears in wemind_task_list as #N, and has a 10-second reject window. It is different from a temporary subtask you may run inside the current turn (if your agent supports one): that temporary subtask does not create a WeMind #N task. In a brain turn, copy the block under the MUST_SEND_VERBATIM marker into your final reply; the daemon does not send a separate dispatch notification. CLI equivalent: wemind task "…" --json.',
        inputSchema: z.object({
          instruction: z
            .string()
            .trim()
            .min(1)
            .describe(
              "Self-contained task instruction for the worker agent (max 4000 characters).",
            ),
          context: z
            .string()
            .trim()
            .max(INSTRUCTION_MAX)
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
        }),
      },
      async ({ instruction, context, agent, cwd }) => {
        if (instruction.length > INSTRUCTION_MAX) {
          return errorResult(
            "invalid_argument",
            `任务说明 ${instruction.length} 字，超过上限 ${INSTRUCTION_MAX}。拆成几条依次发，或把长内容写成文件只发路径。`,
          );
        }
        const badCwd = cwdProblem(cwd);
        if (badCwd) return errorResult("invalid_argument", badCwd);
        if (deps.delegation && deps.isBrainTurn?.() && deps.delegationEnabled?.() === false) {
          return errorResult(
            "task_forbidden",
            "当前关闭了自动派发（delegation: off），请你在当前对话里直接完成。",
          );
        }
        if (deps.delegation && deps.isBrainTurn?.() && deps.delegationEnabled?.()) {
          const result = await deps.delegation.dispatch(owner, {
            instruction,
            context,
            agentKey: agent,
            cwd,
          });
          const head = result.ok
            ? `MUST_SEND_VERBATIM:\n${result.text}\n\n（把标记下方这一段原样放进最终回复；必须保留 #N 和拒绝规则，可以前后加自己的话，但不要发送本行标记。）`
            : result.text;
          return structuredResult(
            head,
            result.ok
              ? { taskId: result.taskId ?? null, status: "pending", text: result.text }
              : { code: "internal_error", message: result.text, retryable: false },
            !result.ok,
          );
        }
        let created: number | undefined;
        let ok = false;
        try {
          const text = dispatchTask(owner, instruction, {
            agentKey: agent,
            cwd,
            context,
            origin: "mcp",
            onTaskId: (id) => {
              created = id;
            },
            onOutcome: (value) => {
              ok = value;
            },
          });
          const succeeded = ok && created !== undefined;
          const data = succeeded
            ? { taskId: created, status: "starting" }
            : { code: "internal_error", message: text || "派发任务失败。", retryable: false };
          return structuredResult(
            succeeded
              ? `${text}\n\n${jsonText({ ok: true, task_id: created, status: "running" })}`
              : `${text}\n\n${jsonText({ ok: false, task_id: created ?? null })}`,
            data,
            !succeeded,
          );
        } catch (e) {
          deps.log("warn", "control-mcp: dispatch failed:", String(e));
          return errorResult("internal_error", `派发任务失败：${String(e)}`);
        }
      },
    );
  }

  server.registerTool(
    "wemind_task_inject",
    {
      title: "Send a reply into a WeMind task",
      description:
        'Send text into an existing task. A task waiting for the user\'s reply gets it immediately; a task still running gets it steered into the current turn when the agent supports it, otherwise queues it in order for the next prompt; an interrupted task resumes from it. Use this to continue a task without waiting for the user to type in WeChat. This is the same action as CLI `wemind task-reply <id> "…" --from <your id> --json`.',
      inputSchema: z.object({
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
      }),
    },
    async ({ task_id, text, expects_reply, from_task_id }) => {
      try {
        if (text.length > MESSAGE_MAX) {
          return errorResult(
            "invalid_argument",
            `消息正文 ${text.length} 字，超过上限 ${MESSAGE_MAX}。拆成几条依次发，或把长内容写成文件只发路径。`,
          );
        }
        if (isWorker && !deps.fromTaskId && !from_task_id) {
          return errorResult(
            "worker_identity_required",
            "worker 发消息缺少任务身份：设置 WEMIND_TASK_ID 或传 from_task_id；CLI 用 --from <编号>（不知道编号跑 wemind task-whoami）。",
          );
        }
        if (deps.fromTaskId && from_task_id && deps.fromTaskId !== from_task_id) {
          return errorResult(
            "invalid_argument",
            `from_task_id（#${from_task_id}）与当前 worker 身份（#${deps.fromTaskId}）不一致。`,
          );
        }
        const fromTaskId = deps.fromTaskId ?? from_task_id;
        if (fromTaskId && !findRecipientTask(owner, fromTaskId)) {
          return errorResult("task_not_found", `没有 #${fromTaskId} 号发送任务。`);
        }
        if (fromTaskId === task_id) {
          return errorResult("self_message_forbidden", "worker 不能给自己发消息。");
        }
        if (expects_reply === true && !fromTaskId) {
          return errorResult(
            "invalid_argument",
            "expects_reply 需要发送方身份：设置 WEMIND_TASK_ID 或传 from_task_id。",
          );
        }
        let ok = true;
        let target: number | undefined;
        let failureCode: "task_not_found" | "internal_error" = "task_not_found";
        let delivery: "immediate" | "queued" | "resumed" | "steered" = "queued";
        const result = await injectTask(owner, text, task_id, undefined, {
          ...(fromTaskId
            ? {
                meta: {
                  messageId: randomUUID(),
                  fromTaskId,
                  fromRole: deps.source,
                  expectsReply: expects_reply === true,
                  createdAt: Date.now(),
                },
              }
            : {}),
          silent: isWorker,
          onOutcome: (v) => {
            ok = v;
          },
          onTaskId: (id) => {
            target = id;
          },
          onDelivery: (value) => {
            delivery = value;
          },
          onFailure: (code) => {
            failureCode = code;
          },
        });
        const data = {
          taskId: target ?? task_id,
          delivery,
          expectsReply: expects_reply === true,
        };
        if (ok && !result.trim())
          return structuredResult(`✅ 已交给 #${target ?? task_id} 号任务。`, data);
        if (!ok) return errorResult(failureCode, result || taskNotFoundMessage(owner, task_id));
        return structuredResult(result, data);
      } catch (e) {
        deps.log("warn", "control-mcp: inject failed:", String(e));
        return errorResult("internal_error", `回复任务失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_attach_file",
    {
      title: "Attach a file, image or video to the current reply",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      description:
        'Stage a local file/image/video (absolute path, path relative to the current turn cwd, file://, or http(s) URL) to be sent with your final reply for this turn. This only stages: nothing is sent until the turn finishes, and staged attachments are discarded if the turn fails or is stopped (the reply notes how many were dropped). Images support up to 25 MB (local and remote); files/videos support up to 200 MB. Up to 20 attachments and 500 MB total per turn. Do NOT use Markdown links to send media. In a worker session that has no task id header, pass from_task_id (the "你的任务编号是 #N" line).',
      inputSchema: z
        .object({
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
        })
        .strict(),
    },
    async (input) => {
      if (!deps.attachFile) {
        return errorResult("NO_ACTIVE_TURN", "当前没有可接收附件的微信回合。");
      }
      try {
        const result = await deps.attachFile(
          { source: deps.source, owner, headerTaskId: deps.fromTaskId },
          input,
        );
        if (result.ok) return structuredResult(result.note, result);
        const text = result.error.hint
          ? `${result.error.message}\n提示：${result.error.hint}`
          : result.error.message;
        return structuredResult(text, result.error, true);
      } catch (e) {
        deps.log("warn", "control-mcp: attach_file failed:", String(e));
        return errorResult("INTERNAL_ERROR", `暂存附件失败：${String(e)}`);
      }
    },
  );

  if (!isWorker) {
    server.registerTool(
      "wemind_task_restore",
      {
        title: "Restore an ended WeMind task",
        description:
          'Restore a previously ended task from chat history. Pass task_id to reconnect its original agent session directly: it appears again with status "等你回复" and does not run until you send it a message. Omit task_id or pass query to list matching ended tasks (candidates only, never auto-picks); then call again with the chosen task_id. Ended tasks are removed from wemind_task_list, so this is the way back. CLI equivalent: wemind task-restore <id|keyword>.',
        inputSchema: z.object({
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
        }),
      },
      async ({ task_id, query, requestId }) => {
        try {
          const response = await handleTaskApi(
            {
              owner,
              source: deps.source,
              ...(deps.fromTaskId !== undefined ? { fromTaskId: deps.fromTaskId } : {}),
              log: deps.log,
              ...(deps.onTaskStopped ? { onTaskStopped: deps.onTaskStopped } : {}),
            },
            {
              action: "restore",
              ...(task_id !== undefined ? { taskId: task_id } : {}),
              ...(query ? { query } : {}),
              ...(requestId ? { requestId } : {}),
            },
          );
          if (!response.ok) {
            return structuredResult(response.error.message, response.error, true);
          }
          const data = response.data as { text: string };
          if (data.text.startsWith("❌")) {
            return errorResult("task_not_found", data.text, data.text);
          }
          return structuredResult(data.text, data);
        } catch (e) {
          deps.log("warn", "control-mcp: restore failed:", String(e));
          return errorResult("internal_error", `恢复任务失败：${String(e)}`);
        }
      },
    );
    server.registerTool(
      "wemind_task_handoff",
      {
        title: "Hand a local agent session to WeMind",
        description:
          'Hand a local agent session (by session_id) to WeMind as a task. Use this when unfinished work done by an agent on this computer should continue in WeChat. The caller must first stop writing to that session locally. The task is added as "等你回复" without auto-running; a running/waiting task on the same agent+session is rejected, and an existing on_computer task with the same session reuses its task id. CLI equivalent: wemind task-handoff <session-id> [--agent <name>] [--cwd <dir>] [--summary <text>].',
        inputSchema: z.object({
          session_id: z
            .string()
            .trim()
            .min(1)
            .max(512)
            .describe("Agent session id to continue in WeMind."),
          agent: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Agent name that owns the session; defaults to the worker agent."),
          cwd: z.string().trim().min(1).optional().describe("Working directory of the session."),
          summary: z.string().trim().min(1).max(2000).optional().describe("Short task summary."),
          requestId: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Idempotency key for retrying the same handoff request."),
        }),
      },
      async ({ session_id, agent, cwd, summary, requestId }) => {
        try {
          const response = await handleTaskApi(
            {
              owner,
              source: deps.source,
              ...(deps.fromTaskId !== undefined ? { fromTaskId: deps.fromTaskId } : {}),
              log: deps.log,
              ...(deps.onTaskStopped ? { onTaskStopped: deps.onTaskStopped } : {}),
            },
            {
              action: "handoff",
              sessionId: session_id,
              ...(agent ? { agent } : {}),
              ...(cwd ? { cwd } : {}),
              ...(summary ? { summary } : {}),
              ...(requestId ? { requestId } : {}),
            },
          );
          if (!response.ok) {
            return structuredResult(response.error.message, response.error, true);
          }
          const data = response.data as { text: string; taskId: number; status: string };
          return structuredResult(data.text, data);
        } catch (e) {
          deps.log("warn", "control-mcp: handoff failed:", String(e));
          return errorResult("internal_error", `移交任务失败：${String(e)}`);
        }
      },
    );
    server.registerTool(
      "wemind_task_stop",
      {
        title: "Stop a WeMind task",
        description:
          'Stop one task, or all running tasks with task_id="all". A running task is killed; a task waiting for a reply is kept for reuse by the pool. Omit task_id to stop the only running task. CLI equivalent: wemind task-stop <id> --json.',
        inputSchema: z.object({
          task_id: z
            .union([z.number().int().positive(), z.literal("all")])
            .optional()
            .describe('Task id, or the string "all".'),
        }),
      },
      async ({ task_id }) => {
        try {
          if (typeof task_id === "number" && deps.delegation?.cancelForTask(owner, task_id)) {
            const dropped = deps.onTaskStopped?.(task_id) ?? 0;
            const text = `🧹 已取消 #${task_id} 号任务（还没开始）。${
              dropped > 0 ? `\n（还有 ${dropped} 个暂存的附件没有提交，已一并丢弃。）` : ""
            }`;
            return structuredResult(text, { text });
          }
          let ok = false;
          const stopped: number[] = [];
          const result = stopTask(owner, task_id, undefined, {
            onOutcome: (value) => {
              ok = value;
            },
            onStopped: (ids) => stopped.push(...ids),
          });
          const dropped = !ok
            ? 0
            : task_id === "all"
              ? (deps.onTaskStopped?.("all") ?? 0)
              : stopped.reduce((sum, id) => sum + (deps.onTaskStopped?.(id) ?? 0), 0);
          const text =
            dropped > 0
              ? `${result}\n（还有 ${dropped} 个暂存的附件没有提交，已一并丢弃。）`
              : result;
          return ok
            ? structuredResult(text, { text })
            : errorResult("task_not_found", text || `没有 #${task_id ?? "指定"} 号任务。`, text);
        } catch (e) {
          deps.log("warn", "control-mcp: stop failed:", String(e));
          return errorResult("internal_error", `结束任务失败：${String(e)}`);
        }
      },
    );
  }
  // 始终注册：关闭时只读查询/导出仍可用，写工具在调用时按实时设置拒绝。
  registerMemoryTools(server, deps);
}
