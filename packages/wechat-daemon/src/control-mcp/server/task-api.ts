import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { LeveledLog } from "../../shared/io/leveled-log.js";
import {
  dispatchTask,
  findRecipientTask,
  injectTask,
  listTasks,
  stopTask,
  type Task,
  type TaskStatus,
} from "../../tasks/task-manager.js";
import { statusLabel } from "../../tasks/task-table.js";
import type { TaskView } from "../shared/task-api.js";
import type {
  TaskApiResponse,
  TaskApiErrorCode,
  TaskApiReplyData,
  TaskApiDispatchData,
  TaskApiStopData,
  TaskApiListData,
  TaskApiShowData,
} from "../shared/task-api.js";
import type { ControlSource } from "../shared/protocol.js";

const MAX_INSTRUCTION = 4_000;
const MAX_LAST_OUTPUT = 2_000;
const MAX_LIST = 50;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;

export type TaskApiDeps = {
  owner: string;
  source: ControlSource;
  fromTaskId?: number;
  log: LeveledLog;
};

const seen = new Map<string, { at: number; response: TaskApiResponse<unknown> }>();

function now(): number {
  return Date.now();
}

export function taskView(t: Task): TaskView {
  return {
    taskId: t.id,
    owner: t.userId,
    agent: t.agent,
    status: t.status,
    statusLabel: statusLabel(t.status),
    turns: t.turns,
    startedAt: t.startedAt || null,
    cwd: t.cwd ?? null,
    origin: t.origin ?? null,
    ...(t.lastOutput ? { lastOutput: clip(t.lastOutput) } : {}),
    queuedMessages: t.pendingInjects?.length ?? 0,
  };
}

function clip(text: string, max = MAX_LAST_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function failure(
  deps: TaskApiDeps,
  code: TaskApiErrorCode,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): TaskApiResponse<never> {
  return {
    schemaVersion: 1,
    ok: false,
    error: { code, message, retryable, ...(details ? { details } : {}) },
    meta: { daemonPid: process.pid, generatedAt: now(), source: "daemon" },
  };
}

function success<T>(data: T, requestId?: string): TaskApiResponse<T> {
  return {
    schemaVersion: 1,
    ok: true,
    data,
    meta: {
      ...(requestId ? { requestId } : {}),
      daemonPid: process.pid,
      generatedAt: now(),
      source: "daemon",
    },
  };
}

function int(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function cwdProblem(cwd: string | undefined): string | null {
  if (!cwd) return null;
  if (cwd.startsWith("\\\\") || cwd.startsWith("//")) return "工作目录不能是网络路径（UNC）。";
  if (!path.isAbsolute(cwd)) return "工作目录必须是绝对路径。";
  try {
    const real = fs.realpathSync(cwd);
    if (real.startsWith("\\\\") || real.startsWith("//")) return "工作目录不能是网络路径（UNC）。";
    if (!fs.statSync(real).isDirectory()) return "工作目录不是文件夹。";
  } catch {
    return "工作目录不存在。";
  }
  return null;
}

function idempotencyKey(deps: TaskApiDeps, requestId: string | undefined): string | undefined {
  if (!requestId) return undefined;
  return `${deps.owner}:${deps.source}:${deps.fromTaskId ?? "-"}:${requestId}`;
}

function replay(key: string | undefined): TaskApiResponse<unknown> | undefined {
  if (!key) return undefined;
  const hit = seen.get(key);
  if (!hit) return undefined;
  if (now() - hit.at > IDEMPOTENCY_TTL_MS) {
    seen.delete(key);
    return undefined;
  }
  return hit.response;
}

function remember(key: string | undefined, response: TaskApiResponse<unknown>): void {
  if (!key) return;
  seen.set(key, { at: now(), response });
  for (const [k, v] of seen) {
    if (now() - v.at > IDEMPOTENCY_TTL_MS) seen.delete(k);
  }
}

export function handleTaskApi(deps: TaskApiDeps, body: unknown): TaskApiResponse<unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return failure(deps, "invalid_argument", "请求体必须是 JSON 对象。");
  }
  const req = body as Record<string, unknown>;
  const action = typeof req.action === "string" ? req.action : "";
  if (!["list", "show", "reply", "dispatch", "stop"].includes(action)) {
    return failure(deps, "invalid_argument", `不认识的任务操作：${action || "（空）"}`);
  }
  if (action === "dispatch" || action === "stop") {
    if (deps.source === "worker") {
      return failure(deps, "task_forbidden", "worker 不能派发或结束任务；请把需求发给已有任务。");
    }
  }
  if (action === "list") {
    const status = typeof req.status === "string" ? (req.status as TaskStatus) : undefined;
    if (status && !["pending", "running", "waiting", "interrupted"].includes(status)) {
      return failure(deps, "invalid_argument", `不认识的任务状态：${status}`);
    }
    const limit =
      Number.isInteger(Number(req.limit)) && Number(req.limit) > 0
        ? Math.min(Number(req.limit), MAX_LIST)
        : MAX_LIST;
    const tasks = listTasks(deps.owner)
      .filter((t) => !status || t.status === status)
      .sort((a, b) => a.id - b.id)
      .slice(0, limit)
      .map(taskView);
    return success<TaskApiListData>({ tasks });
  }

  if (action === "show") {
    const id = int(req.taskId);
    if (!id) return failure(deps, "invalid_argument", "taskId 必须是正整数。");
    const task = findRecipientTask(deps.owner, id);
    if (!task)
      return failure(deps, "task_not_found", `没有 #${id} 号任务。`, false, { taskId: id });
    return success<TaskApiShowData>({ task: taskView(task) });
  }

  if (action === "reply") {
    const target = int(req.taskId);
    const text = typeof req.text === "string" ? req.text.trim() : "";
    if (!target) return failure(deps, "invalid_argument", "taskId 必须是正整数。");
    if (!text) return failure(deps, "invalid_argument", "消息正文不能为空。");
    if (text.length > MAX_INSTRUCTION)
      return failure(deps, "invalid_argument", `消息正文最多 ${MAX_INSTRUCTION} 字。`);
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key);
    if (hit) return hit;
    let fromTaskId =
      deps.source === "worker" ? (deps.fromTaskId ?? int(req.fromTaskId)) : int(req.fromTaskId);
    if (deps.source === "worker") {
      if (!fromTaskId) {
        return failure(deps, "worker_identity_required", "worker 发消息缺少任务身份。");
      }
      if (deps.fromTaskId && int(req.fromTaskId) && int(req.fromTaskId) !== deps.fromTaskId) {
        return failure(deps, "invalid_argument", "fromTaskId 与当前 worker 身份不一致。");
      }
    }
    if (fromTaskId === target) {
      return failure(deps, "self_message_forbidden", "worker 不能给自己发消息。");
    }
    if (fromTaskId && !findRecipientTask(deps.owner, fromTaskId)) {
      return failure(deps, "task_not_found", `没有 #${fromTaskId} 号发送任务。`, false, {
        taskId: fromTaskId,
      });
    }
    const messageId = randomUUID();
    let delivery: TaskApiReplyData["delivery"] = "queued";
    let ok = false;
    let actualTarget: number | undefined;
    const textOut = injectTask(deps.owner, text, target, undefined, {
      ...(fromTaskId
        ? {
            meta: {
              messageId,
              ...(requestId ? { requestId } : {}),
              fromTaskId,
              fromRole: deps.source,
              expectsReply: req.expectsReply === true,
              createdAt: now(),
            },
          }
        : {}),
      silent: deps.source === "worker",
      onTaskId: (id) => {
        actualTarget = id;
      },
      onOutcome: (value) => {
        ok = value;
      },
      onDelivery: (value) => {
        delivery = value;
      },
    });
    if (!ok || !actualTarget) {
      return failure(deps, "task_not_found", textOut || `没有 #${target} 号任务。`, false, {
        taskId: target,
      });
    }
    const response = success<TaskApiReplyData>(
      {
        taskId: actualTarget,
        messageId,
        delivery,
        expectsReply: req.expectsReply === true,
      },
      requestId,
    );
    remember(key, response);
    return response;
  }

  if (action === "dispatch") {
    const instruction = typeof req.instruction === "string" ? req.instruction.trim() : "";
    if (!instruction) return failure(deps, "invalid_argument", "任务说明不能为空。");
    if (instruction.length > MAX_INSTRUCTION)
      return failure(deps, "invalid_argument", `任务说明最多 ${MAX_INSTRUCTION} 字。`);
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key);
    if (hit) return hit;
    const cwd = typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : undefined;
    const badCwd = cwdProblem(cwd);
    if (badCwd) return failure(deps, "invalid_argument", badCwd);
    let created: number | undefined;
    let ok = false;
    const text = dispatchTask(deps.owner, instruction, {
      ...(typeof req.context === "string" && req.context.trim()
        ? { context: req.context.trim() }
        : {}),
      ...(typeof req.agent === "string" && req.agent.trim() ? { agentKey: req.agent.trim() } : {}),
      ...(cwd ? { cwd } : {}),
      origin: "mcp",
      onTaskId: (id) => {
        created = id;
      },
      onOutcome: (value) => {
        ok = value;
      },
    });
    if (!ok || !created) {
      return failure(deps, "invalid_argument", text || "派发任务失败。");
    }
    const response = success<TaskApiDispatchData>(
      { taskId: created, status: "starting" },
      requestId,
    );
    remember(key, response);
    return response;
  }

  if (action === "stop") {
    const rawIds = req.taskIds;
    if (rawIds !== undefined) {
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        return failure(deps, "invalid_argument", "taskIds 必须是非空正整数数组。");
      }
      const ids = rawIds.map(int);
      if (ids.some((id) => id === undefined)) {
        return failure(deps, "invalid_argument", "taskIds 必须全部是正整数。");
      }
      const distinct = [...new Set(ids as number[])].sort((a, b) => a - b);
      let ok = false;
      const text = stopTask(deps.owner, distinct, undefined, {
        onOutcome: (value) => {
          ok = value;
        },
      });
      if (!ok) return failure(deps, "invalid_argument", text, false, { taskIds: distinct });
      return success<TaskApiStopData>({ text });
    }
    const raw = req.taskId;
    const target = raw === "all" ? "all" : raw === undefined ? undefined : int(raw);
    if (raw !== undefined && raw !== "all" && !target) {
      return failure(deps, "invalid_argument", "taskId 必须是正整数或 all。");
    }
    let ok = false;
    const text = stopTask(deps.owner, target as number | "all" | undefined, undefined, {
      onOutcome: (value) => {
        ok = value;
      },
    });
    if (!ok) return failure(deps, "invalid_argument", text, false);
    return success<TaskApiStopData>({ text });
  }

  return failure(deps, "invalid_argument", "不支持的任务操作。");
}
