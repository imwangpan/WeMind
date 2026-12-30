import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import type { LeveledLog } from "../../shared/io/leveled-log.js";
import { findLatestLocalSession } from "../../sessions/local-session.js";
import {
  handoffTask,
  dispatchTask,
  findRecipientTask,
  injectTask,
  listTasks,
  restoreTask,
  stopTask,
  taskNotFoundMessage,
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
  TaskApiRestoreData,
  TaskApiHandoffData,
} from "../shared/task-api.js";
import type { ControlSource } from "../shared/protocol.js";

const MAX_INSTRUCTION = 4_000;
const MAX_MESSAGE = 16_000;
const MAX_LAST_OUTPUT = 2_000;
const MAX_LIST = 50;
const IDEMPOTENCY_TTL_MS = 10 * 60_000;

export type TaskApiDeps = {
  owner: string;
  source: ControlSource;
  fromTaskId?: number;
  log: LeveledLog;
  /** 任务停止后清理该任务的媒体路线 / 暂存，返回丢弃的附件数。 */
  onTaskStopped?: (taskId: number | "all" | undefined) => number;
};

type SeenEntry = {
  at: number;
  fingerprint: string;
  response: TaskApiResponse<unknown>;
};

const seen = new Map<string, SeenEntry>();

function now(): number {
  return Date.now();
}

export function taskView(t: Task, full = false): TaskView {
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
    ...(t.sessionId ? { sessionId: t.sessionId } : {}),
    ...(t.lastOutput ? { lastOutput: full ? t.lastOutput : clip(t.lastOutput) } : {}),
    ...(t.summary ? { summary: t.summary } : {}),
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
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : undefined;
  if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

/** 稳定序列化，用于判断同一 requestId 的请求体是否真的相同。 */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(",")}}`;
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

type ReplayResult = {
  response?: TaskApiResponse<unknown>;
  conflict?: boolean;
};

function replay(key: string | undefined, fingerprint: string): ReplayResult | undefined {
  if (!key) return undefined;
  const hit = seen.get(key);
  if (!hit) return undefined;
  if (now() - hit.at > IDEMPOTENCY_TTL_MS) {
    seen.delete(key);
    return undefined;
  }
  if (hit.fingerprint !== fingerprint) return { conflict: true };
  return { response: hit.response };
}

function remember(
  key: string | undefined,
  fingerprint: string,
  response: TaskApiResponse<unknown>,
): void {
  if (!key) return;
  seen.set(key, { at: now(), fingerprint, response });
  for (const [k, v] of seen) {
    if (now() - v.at > IDEMPOTENCY_TTL_MS) seen.delete(k);
  }
}

export async function handleTaskApi(
  deps: TaskApiDeps,
  body: unknown,
): Promise<TaskApiResponse<unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return failure(deps, "invalid_argument", "请求体必须是 JSON 对象。");
  }
  const req = body as Record<string, unknown>;
  const action = typeof req.action === "string" ? req.action : "";
  if (!["list", "show", "reply", "dispatch", "stop", "restore", "handoff"].includes(action)) {
    return failure(deps, "invalid_argument", `不认识的任务操作：${action || "（空）"}`);
  }
  if (action === "dispatch" || action === "stop" || action === "restore") {
    if (deps.source === "worker") {
      return failure(
        deps,
        "task_forbidden",
        "worker 不能派发、恢复或结束任务；请把需求发给已有任务。",
      );
    }
  }
  if (action === "handoff" && deps.source === "worker") {
    return failure(
      deps,
      "task_forbidden",
      "worker 不能移交电脑端会话；请让用户在本地 Agent 里把任务转到微信。",
    );
  }
  if (action === "list") {
    const status = typeof req.status === "string" ? (req.status as TaskStatus) : undefined;
    if (
      status &&
      !["pending", "running", "waiting", "interrupted", "on_computer"].includes(status)
    ) {
      return failure(deps, "invalid_argument", `不认识的任务状态：${status}`);
    }
    const limit = Math.min(int(req.limit) ?? MAX_LIST, MAX_LIST);
    // 列表默认给最新的：任务多时旧任务不该把新任务挤出窗口。
    const tasks = listTasks(deps.owner)
      .filter((t) => !status || t.status === status)
      .sort((a, b) => a.id - b.id)
      .slice(-limit)
      .map((t) => taskView(t));
    return success<TaskApiListData>({ tasks });
  }

  if (action === "show") {
    const id = int(req.taskId);
    if (!id) return failure(deps, "invalid_argument", "taskId 必须是正整数。");
    const task = findRecipientTask(deps.owner, id);
    if (!task)
      return failure(deps, "task_not_found", taskNotFoundMessage(deps.owner, id), false, {
        taskId: id,
      });
    return success<TaskApiShowData>({ task: taskView(task, req.full === true) });
  }

  if (action === "reply") {
    const target = int(req.taskId);
    const text = typeof req.text === "string" ? req.text.trim() : "";
    if (!target) return failure(deps, "invalid_argument", "taskId 必须是正整数。");
    if (!text) return failure(deps, "invalid_argument", "消息正文不能为空。");
    if (text.length > MAX_MESSAGE)
      return failure(
        deps,
        "invalid_argument",
        `消息正文 ${text.length} 字，超过上限 ${MAX_MESSAGE}。拆成几条依次发，或把长内容写成文件只发路径。`,
      );
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    // 先把身份定下来再算幂等 key：配置文件型 worker 的 fromTaskId 只在 body 里，不能都落到 "-"。
    const fromTaskId =
      deps.source === "worker" ? (deps.fromTaskId ?? int(req.fromTaskId)) : int(req.fromTaskId);
    const fingerprint = canonical(req);
    const key = idempotencyKey({ ...deps, fromTaskId }, requestId);
    const hit = replay(key, fingerprint);
    if (hit?.conflict) {
      return failure(
        deps,
        "request_conflict",
        `requestId ${requestId} 已经用于另一条请求，内容不一致。`,
        false,
        { requestId },
      );
    }
    if (hit?.response) return hit.response;
    if (deps.source === "worker") {
      if (!fromTaskId) {
        return failure(
          deps,
          "worker_identity_required",
          "worker 发消息缺少任务身份：设置 WEMIND_TASK_ID 或传 from_task_id；CLI 用 --from <编号>（不知道编号跑 wemind task-whoami）。",
        );
      }
      if (deps.fromTaskId && int(req.fromTaskId) && int(req.fromTaskId) !== deps.fromTaskId) {
        return failure(deps, "invalid_argument", "fromTaskId 与当前 worker 身份不一致。");
      }
    }
    if (req.expectsReply === true && !fromTaskId) {
      return failure(
        deps,
        "invalid_argument",
        "expectsReply 需要发送方身份：worker 用 WEMIND_TASK_ID / fromTaskId，外部调用请传 fromTaskId。",
      );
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
    let failureCode: "task_not_found" | "internal_error" = "task_not_found";
    const textOut = await injectTask(deps.owner, text, target, undefined, {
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
      onFailure: (code) => {
        failureCode = code;
      },
    });
    if (!ok || !actualTarget) {
      return failure(deps, failureCode, textOut || taskNotFoundMessage(deps.owner, target), false, {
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
    remember(key, fingerprint, response);
    return response;
  }

  if (action === "dispatch") {
    const instruction = typeof req.instruction === "string" ? req.instruction.trim() : "";
    if (!instruction) return failure(deps, "invalid_argument", "任务说明不能为空。");
    if (instruction.length > MAX_INSTRUCTION)
      return failure(
        deps,
        "invalid_argument",
        `任务说明 ${instruction.length} 字，超过上限 ${MAX_INSTRUCTION}。拆成几条依次发，或把长内容写成文件只发路径。`,
      );
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const fingerprint = canonical(req);
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key, fingerprint);
    if (hit?.conflict) {
      return failure(
        deps,
        "request_conflict",
        `requestId ${requestId} 已经用于另一条请求，内容不一致。`,
        false,
        { requestId },
      );
    }
    if (hit?.response) return hit.response;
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
      origin: deps.source === "external" ? "cli" : "mcp",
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
    remember(key, fingerprint, response);
    return response;
  }

  if (action === "restore") {
    const taskId = int(req.taskId);
    if (req.taskId !== undefined && !taskId)
      return failure(deps, "invalid_argument", "taskId 必须是正整数。");
    const query = typeof req.query === "string" ? req.query.trim() : undefined;
    // 恢复可能耗时几十秒；幂等重放避免超时重试并发恢复同一条。
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const fingerprint = canonical(req);
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key, fingerprint);
    if (hit?.conflict) {
      return failure(
        deps,
        "request_conflict",
        `requestId ${requestId} 已经用于另一条请求，内容不一致。`,
        false,
        { requestId },
      );
    }
    if (hit?.response) return hit.response;
    const text = await restoreTask(deps.owner, taskId, query || undefined);
    const response = success<TaskApiRestoreData>({ text }, requestId);
    remember(key, fingerprint, response);
    return response;
  }

  if (action === "handoff") {
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const fingerprint = canonical(req);
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key, fingerprint);
    if (hit?.conflict) {
      return failure(
        deps,
        "request_conflict",
        `requestId ${requestId} 已经用于另一条请求，内容不一致。`,
        false,
        { requestId },
      );
    }
    if (hit?.response) return hit.response;
    const cwd = typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : undefined;
    const badCwd = cwdProblem(cwd);
    if (badCwd) return failure(deps, "invalid_argument", badCwd);
    const summary = typeof req.summary === "string" ? req.summary.trim() : undefined;
    if (summary && summary.length > 2000)
      return failure(deps, "invalid_argument", "summary 超过 2000 字，精简到要点即可。");
    const requestedAgent =
      typeof req.agent === "string" && req.agent.trim() ? req.agent.trim() : undefined;
    let sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
    if (!sessionId) {
      if (!cwd) {
        return failure(
          deps,
          "invalid_argument",
          "省略 session_id 时需同时提供 cwd（本地会话的工作目录）。",
        );
      }
      if (!requestedAgent) {
        return failure(
          deps,
          "invalid_argument",
          "省略 session_id 时需同时提供 agent（例如 pi、claude-code、codex、opencode）。",
        );
      }
      const found = findLatestLocalSession(requestedAgent, cwd);
      if (!found) {
        return failure(
          deps,
          "invalid_argument",
          `找不到 ${requestedAgent} 在 ${cwd} 最近使用的本地会话；请让 Agent 传 session_id，或确认 agent/cwd 是否正确。`,
        );
      }
      sessionId = found.sessionId;
    }
    const result = handoffTask(deps.owner, {
      sessionId,
      ...(requestedAgent ? { agent: requestedAgent } : {}),
      ...(cwd ? { cwd } : {}),
      ...(summary ? { summary } : {}),
      origin: deps.source === "external" ? "cli" : "mcp",
    });
    if (!result.ok) return failure(deps, result.code, result.text);
    const response = success<TaskApiHandoffData>(
      { taskId: result.taskId, status: "waiting", text: result.text },
      requestId,
    );
    remember(key, fingerprint, response);
    return response;
  }

  if (action === "stop") {
    // mode 默认 end（老客户端只说 stop 时还是「杀进程 + 删记录」）；
    // 新 CLI 的 task-stop 传 "stop"，只发 session/cancel。
    //
    // 幂等：stop 与 reply/dispatch 一样认 `requestId`。客户端超时重试、用户连点两下都会重复发同一个请求，
    // 而一次 end 会杀进程、删记录、收件人指针，第二次重跑拿到的就是「没有这个任务」并把它当失败报给调用方。
    const mode: "stop" | "end" = req.mode === "stop" ? "stop" : "end";
    const requestId = typeof req.requestId === "string" ? req.requestId.trim() : undefined;
    const fingerprint = canonical(req);
    const key = idempotencyKey(deps, requestId);
    const hit = replay(key, fingerprint);
    if (hit?.conflict) {
      return failure(
        deps,
        "request_conflict",
        `requestId ${requestId} 已经用于另一条请求，内容不一致。`,
        false,
        { requestId },
      );
    }
    if (hit?.response) return hit.response;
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
      const stopped: number[] = [];
      const text = stopTask(
        deps.owner,
        distinct,
        undefined,
        {
          onOutcome: (value) => {
            ok = value;
          },
          onStopped: (ids) => stopped.push(...ids),
        },
        mode,
      );
      if (!ok) return failure(deps, "invalid_argument", text, false, { taskIds: distinct });
      const dropped = stopped.reduce((sum, id) => sum + (deps.onTaskStopped?.(id) ?? 0), 0);
      const response = success<TaskApiStopData>({
        text: dropped ? `${text}\n（已清理 ${dropped} 个未送达附件）` : text,
      });
      remember(key, fingerprint, response);
      return response;
    }
    const raw = req.taskId;
    const target = raw === "all" ? "all" : raw === undefined ? undefined : int(raw);
    if (raw !== undefined && raw !== "all" && !target) {
      return failure(deps, "invalid_argument", "taskId 必须是正整数或 all。");
    }
    let ok = false;
    const stopped: number[] = [];
    const text = stopTask(
      deps.owner,
      target as number | "all" | undefined,
      undefined,
      {
        onOutcome: (value) => {
          ok = value;
        },
        onStopped: (ids) => stopped.push(...ids),
      },
      mode,
    );
    if (!ok) return failure(deps, "invalid_argument", text, false);
    // "all" 用一次清理（连收件人指针一起收）；单条/省略编号时只清实际停掉的那些。
    // 停止（mode=stop）不删记录、不杀进程，也不动收件人/暂存附件。
    const dropped =
      mode === "stop"
        ? 0
        : raw === "all"
          ? (deps.onTaskStopped?.("all") ?? 0)
          : stopped.reduce((sum, id) => sum + (deps.onTaskStopped?.(id) ?? 0), 0);
    const response = success<TaskApiStopData>({
      text: dropped ? `${text}\n（已清理 ${dropped} 个未送达附件）` : text,
    });
    remember(key, fingerprint, response);
    return response;
  }

  return failure(deps, "invalid_argument", "不支持的任务操作。");
}
