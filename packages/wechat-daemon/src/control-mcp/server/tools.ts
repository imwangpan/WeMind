import fs from "node:fs";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";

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
import { formatUsage } from "../../shared/usage.js";
import type { LeveledLog } from "../../shared/io/leveled-log.js";
import type { TaskDelegation } from "../../daemon/task-delegation.js";
import {
  CONTROL_MCP_GUIDE,
  EXTERNAL_CONTROL_MCP_GUIDE,
  WORKER_CONTROL_MCP_GUIDE,
} from "../shared/instructions.js";
import { registerAccountFreeTools } from "../shared/account-free-tools.js";
import { controlToolRegistration } from "../shared/tool-catalog.js";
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
  const canDispatch = deps.source === "brain";

  registerAccountFreeTools(server, {
    helpText: isWorker
      ? WORKER_CONTROL_MCP_GUIDE
      : canDispatch
        ? CONTROL_MCP_GUIDE
        : EXTERNAL_CONTROL_MCP_GUIDE,
  });

  server.registerTool("wemind_whoami", controlToolRegistration("wemind_whoami"), async () => {
    const taskId = deps.fromTaskId ?? null;
    const data = {
      from_task_id: taskId,
      can_dispatch: canDispatch,
      owner,
      source: deps.source,
    };
    const role = isWorker
      ? "Worker role: this MCP lets you read and message existing background tasks; you cannot dispatch or stop tasks."
      : canDispatch
        ? "You can read, dispatch, message and stop background tasks."
        : "External role: you can read, message and hand off local agent sessions; dispatch/restore/stop are available only to the WeMind brain role.";
    const text =
      taskId === null
        ? `你在 WeMind 里没有任务编号（source: ${deps.source}）。${role}${isWorker ? "\n配置型 worker 的 MCP 进程没有任务编号：从首轮任务提示里的「你的任务编号是 #N」读编号，或跑 CLI wemind task-whoami --json。" : ""}\n${jsonText(data)}`
        : `你是 WeMind 任务 #${taskId}（owner ${owner}）。${role}\n${jsonText(data)}`;
    return structuredResult(text, data);
  });

  server.registerTool(
    "wemind_daemon_status",
    controlToolRegistration("wemind_daemon_status"),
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
    "wemind_task_list",
    controlToolRegistration("wemind_task_list", { worker: isWorker }),
    async () => {
      const tasks = listTasks(owner);
      const data = { tasks: tasks.map(taskView) };
      if (!tasks.length) return structuredResult("（没有任务）\n\n" + jsonText(data), data);
      return structuredResult(`${renderTaskList(owner)}\n\n${jsonText(data)}`, data);
    },
  );

  server.registerTool(
    "wemind_task_status",
    controlToolRegistration("wemind_task_status"),
    async (input) => {
      const { task_id } = input as { task_id: number };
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

  if (canDispatch) {
    server.registerTool(
      "wemind_task_dispatch",
      controlToolRegistration("wemind_task_dispatch"),
      async (input) => {
        const { instruction, context, agent, cwd } = input as {
          instruction: string;
          context?: string;
          agent?: string;
          cwd?: string;
        };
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
    controlToolRegistration("wemind_task_inject"),
    async (input) => {
      const { task_id, text, expects_reply, from_task_id } = input as {
        task_id: number;
        text: string;
        expects_reply?: boolean;
        from_task_id?: number;
      };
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
    controlToolRegistration("wemind_attach_file", { strict: true }),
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

  if (canDispatch) {
    server.registerTool(
      "wemind_task_restore",
      controlToolRegistration("wemind_task_restore"),
      async (input) => {
        const { task_id, query, requestId } = input as {
          task_id?: number;
          query?: string;
          requestId?: string;
        };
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
      "wemind_task_stop",
      controlToolRegistration("wemind_task_stop"),
      async (input) => {
        const { task_id } = input as { task_id?: number | "all" };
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
  // 外部本地 Agent 也能把电脑端会话交给 WeMind（用户说「转到手机」时由 Agent 自己调用）；worker 不注册。
  if (deps.source === "brain" || deps.source === "external") {
    server.registerTool(
      "wemind_task_handoff",
      controlToolRegistration("wemind_task_handoff"),
      async (input) => {
        const { session_id, agent, cwd, summary, requestId } = input as {
          session_id?: string;
          agent?: string;
          cwd?: string;
          summary?: string;
          requestId?: string;
        };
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
              ...(session_id ? { sessionId: session_id } : {}),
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
  }
  // 始终注册：关闭时只读查询/导出仍可用，写工具在调用时按实时设置拒绝。
  registerMemoryTools(server, deps);
}
