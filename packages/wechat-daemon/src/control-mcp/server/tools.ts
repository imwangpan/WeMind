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
  type Task,
} from "../../tasks/task-manager.js";
import { statusLabel } from "../../tasks/task-table.js";
import { brainUsageOf } from "../../acp/acp-brain.js";
import { getAgent } from "../../agents/agent-slot.js";
import { formatUsage } from "../../shared/usage.js";
import type { LeveledLog } from "../../shared/io/leveled-log.js";
import type { TaskDelegation } from "../../daemon/task-delegation.js";
import { CONTROL_MCP_GUIDE, WORKER_CONTROL_MCP_GUIDE } from "../shared/instructions.js";
import { randomUUID } from "node:crypto";
import type { ControlSource } from "../shared/protocol.js";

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
};

const INSTRUCTION_MAX = 4_000;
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
    last_output: clip(t.lastOutput),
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
    "wemind_task_list",
    {
      title: "List WeMind tasks",
      description: isWorker
        ? "List the tasks owned by this WeMind account. Shows task id, agent, status, turns, working directory, and the most recent output. Use it before sending a message to another task."
        : "List the tasks owned by this WeMind account. Shows task id, agent, status, turns, working directory, and the most recent output. Use it before dispatching or stopping a task.",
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
        "Read one task by id. Returns its status, agent, turns, working directory, and recent output. Use it to check whether a task is still running, waiting for a reply, or interrupted.",
      inputSchema: z.object({
        task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
      }),
    },
    async ({ task_id }) => {
      const task = findRecipientTask(owner, task_id);
      if (!task)
        return structuredResult(
          `没有 #${task_id} 号任务。`,
          { code: "task_not_found", message: `没有 #${task_id} 号任务。`, retryable: false },
          true,
        );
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
          "Start a WeMind background task with the worker agent. Write a self-contained instruction: the worker does not see the current chat; pass context for the part it needs. This task survives the current turn, appears in wemind_task_list as #N, and has a 10-second reject window. It is different from a temporary subtask you may run inside the current turn (if your agent supports one): that temporary subtask does not create a WeMind #N task. In a brain turn, copy the block under the MUST_SEND_VERBATIM marker into your final reply; the daemon does not send a separate dispatch notification.",
        inputSchema: z.object({
          instruction: z
            .string()
            .trim()
            .min(1)
            .max(INSTRUCTION_MAX)
            .describe("Self-contained task instruction for the worker agent."),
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
        "Send text into an existing task. A task waiting for the user's reply gets it immediately; a task still running queues it in order and picks it up as the next prompt right after the current turn; an interrupted task resumes from it. Use this to continue a task without waiting for the user to type in WeChat.",
      inputSchema: z.object({
        task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
        text: z.string().trim().min(1).max(INSTRUCTION_MAX).describe("Reply text for the task."),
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
        if (isWorker && !deps.fromTaskId && !from_task_id) {
          return errorResult(
            "worker_identity_required",
            "worker 发消息缺少任务身份：设置 WEMIND_TASK_ID 或传 from_task_id。",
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
        let delivery: "immediate" | "queued" | "resumed" = "queued";
        const result = injectTask(owner, text, task_id, undefined, {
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
        if (!ok) return errorResult(failureCode, result || `没有 #${task_id} 号任务。`);
        return structuredResult(result, data);
      } catch (e) {
        deps.log("warn", "control-mcp: inject failed:", String(e));
        return errorResult("internal_error", `回复任务失败：${String(e)}`);
      }
    },
  );

  if (!isWorker) {
    server.registerTool(
      "wemind_task_stop",
      {
        title: "Stop a WeMind task",
        description:
          'Stop one task, or all running tasks with task_id="all". A running task is killed; a task waiting for a reply is kept for reuse by the pool. Omit task_id to stop the only running task.',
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
}
