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
import type { LeveledLog } from "../../shared/io/leveled-log.js";
import { CONTROL_MCP_GUIDE } from "../shared/instructions.js";

export type ControlToolDeps = {
  owner: string;
  dataDir: string;
  version: string;
  log: LeveledLog;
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
    last_output: clip(t.lastOutput),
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

  server.registerTool(
    "wemind_help",
    {
      title: "WeMind control MCP help",
      description:
        "Show how to use and configure this WeMind control MCP server: prerequisites, tool list, delegation workflow, and client configuration.",
      inputSchema: z.object({}),
    },
    async () => textResult(CONTROL_MCP_GUIDE),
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
      const counts = {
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
        tasks: counts,
      };
      return textResult(jsonText(status));
    },
  );

  server.registerTool(
    "wemind_task_list",
    {
      title: "List WeMind tasks",
      description:
        "List the tasks owned by this WeMind account. Shows task id, agent, status, turns, working directory, and the most recent output. Use it before dispatching or stopping a task.",
      inputSchema: z.object({}),
    },
    async () => {
      const tasks = listTasks(owner);
      if (!tasks.length) return textResult("（没有任务）\n\n" + jsonText({ tasks: [] }));
      return textResult(`${renderTaskList(owner)}\n\n${jsonText({ tasks: tasks.map(taskView) })}`);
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
      if (!task) return textResult(`没有 #${task_id} 号任务。`, true);
      return textResult(jsonText({ task: taskView(task) }));
    },
  );

  server.registerTool(
    "wemind_task_dispatch",
    {
      title: "Dispatch a WeMind task",
      description:
        "Start a background task with the worker agent. The task runs asynchronously and reports its result in WeChat; this call returns immediately with the new task id. Write a self-contained instruction: the worker does not see the current chat.",
      inputSchema: z.object({
        instruction: z
          .string()
          .trim()
          .min(1)
          .max(INSTRUCTION_MAX)
          .describe("Self-contained task instruction for the worker agent."),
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
    async ({ instruction, agent, cwd }) => {
      const badCwd = cwdProblem(cwd);
      if (badCwd) return textResult(badCwd, true);
      let created: number | undefined;
      let ok = false;
      try {
        const text = dispatchTask(owner, instruction, {
          agentKey: agent,
          cwd,
          onTaskId: (id) => {
            created = id;
          },
          onOutcome: (value) => {
            ok = value;
          },
        });
        const succeeded = ok && created !== undefined;
        return textResult(
          succeeded
            ? `${text}\n\n${jsonText({ ok: true, task_id: created })}`
            : `${text}\n\n${jsonText({ ok: false, task_id: created ?? null })}`,
          !succeeded,
        );
      } catch (e) {
        deps.log("warn", "control-mcp: dispatch failed:", String(e));
        return textResult(`派发任务失败：${String(e)}`, true);
      }
    },
  );

  server.registerTool(
    "wemind_task_inject",
    {
      title: "Reply to a waiting WeMind task",
      description:
        "Send text into a task that is waiting for the user's reply. Use this when a task asks a question and you want to continue it without waiting for the user to type in WeChat.",
      inputSchema: z.object({
        task_id: z.number().int().positive().describe("Task id shown by wemind_task_list."),
        text: z.string().trim().min(1).max(INSTRUCTION_MAX).describe("Reply text for the task."),
      }),
    },
    async ({ task_id, text }) => {
      try {
        let ok = true;
        let target: number | undefined;
        const result = injectTask(owner, text, task_id, undefined, {
          onOutcome: (v) => {
            ok = v;
          },
          onTaskId: (id) => {
            target = id;
          },
        });
        if (ok && !result.trim()) return textResult(`✅ 已交给 #${target ?? task_id} 号任务。`);
        return textResult(result, !ok);
      } catch (e) {
        deps.log("warn", "control-mcp: inject failed:", String(e));
        return textResult(`回复任务失败：${String(e)}`, true);
      }
    },
  );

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
        let ok = false;
        const result = stopTask(owner, task_id, undefined, {
          onOutcome: (value) => {
            ok = value;
          },
        });
        const dropped = deps.onTaskStopped?.(task_id) ?? 0;
        const text =
          dropped > 0
            ? `${result}\n（还有 ${dropped} 个暂存的附件没有提交，已一并丢弃。）`
            : result;
        return textResult(text, !ok);
      } catch (e) {
        deps.log("warn", "control-mcp: stop failed:", String(e));
        return textResult(`结束任务失败：${String(e)}`, true);
      }
    },
  );
}
