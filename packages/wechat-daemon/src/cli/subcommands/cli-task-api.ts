import {
  callTaskApi,
  taskApiErrorJson,
  taskApiExitCode,
  TaskApiClientError,
} from "../../control-mcp/client/task-api.js";
import { accountDir } from "@wemind/wechat-ilink-core";
import { detectCurrentApplyTask } from "../apply-tasks.js";
import { inspectTaskStore } from "../../tasks/task-store.js";
import { statusLabel } from "../../tasks/task-table.js";
import type {
  TaskApiReplyData,
  TaskApiRequest,
  TaskApiResponse,
  TaskApiShowData,
  TaskView,
} from "../../control-mcp/shared/task-api.js";
import { pickKey } from "../cli-context.js";

function parseId(raw: string, label = "任务编号"): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1)
    throw new TaskApiClientError("invalid_argument", `${label}必须是正整数：${raw}`, 2);
  return n;
}

function keyFor(sel?: string): string {
  try {
    return pickKey(sel);
  } catch (e) {
    throw new TaskApiClientError("invalid_argument", e instanceof Error ? e.message : String(e), 2);
  }
}

/** 尊重 WECHAT_DATA_DIR：daemon 可能不在默认账号目录里。 */
function clientFor(keySel?: string): { key: string; dataDir?: string } {
  const dataDir = process.env.WECHAT_DATA_DIR?.trim();
  // 显式 data dir 时 runtime 文件就在这个目录，不需要账号注册表；不能因为没配默认账号就失败。
  if (dataDir) return { key: keySel?.trim() || "data-dir", dataDir };
  return { key: keyFor(keySel) };
}

function printJson(value: TaskApiResponse<unknown>): string {
  return JSON.stringify(value);
}

async function runJson(fn: () => Promise<TaskApiResponse<unknown>>): Promise<string> {
  try {
    return printJson(await fn());
  } catch (e) {
    process.exitCode = taskApiExitCode(e);
    return JSON.stringify(taskApiErrorJson(e));
  }
}

export type ParsedTaskJsonArgs = {
  args: string[];
  json: boolean;
  from?: number;
  requestId?: string;
  expectsReply?: boolean;
  full?: boolean;
  limit?: number;
  task?: number;
  error?: TaskApiClientError;
};

export function parseTaskJsonArgs(rest: string[]): ParsedTaskJsonArgs {
  let json = false;
  let from: number | undefined;
  let requestId: string | undefined;
  let expectsReply = false;
  let full = false;
  let limit: number | undefined;
  let task: number | undefined;
  let error: TaskApiClientError | undefined;
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--from") {
      const raw = rest[++i];
      if (!raw) {
        error ??= new TaskApiClientError("invalid_argument", "--from 缺少任务编号", 2);
        continue;
      }
      try {
        from = parseId(raw, "--from");
      } catch (e) {
        error ??=
          e instanceof TaskApiClientError
            ? e
            : new TaskApiClientError("invalid_argument", String(e), 2);
      }
      continue;
    }
    if (arg === "--request-id") {
      const raw = rest[++i];
      if (!raw) {
        error ??= new TaskApiClientError("invalid_argument", "--request-id 缺少参数值", 2);
        continue;
      }
      requestId = raw;
      continue;
    }
    if (arg === "--expects-reply") {
      expectsReply = true;
      continue;
    }
    if (arg === "--full") {
      full = true;
      continue;
    }
    if (arg === "--task") {
      const raw = rest[++i];
      if (!raw) {
        error ??= new TaskApiClientError("invalid_argument", "--task 缺少任务编号", 2);
        continue;
      }
      try {
        task = parseId(raw, "--task");
      } catch (e) {
        error ??=
          e instanceof TaskApiClientError
            ? e
            : new TaskApiClientError("invalid_argument", String(e), 2);
      }
      continue;
    }
    if (arg === "--limit") {
      const raw = rest[++i];
      if (!raw) {
        error ??= new TaskApiClientError("invalid_argument", "--limit 缺少参数值", 2);
        continue;
      }
      if (!/^[1-9]\d*$/.test(raw)) {
        error ??= new TaskApiClientError("invalid_argument", `--limit 必须是正整数：${raw}`, 2);
        continue;
      }
      limit = Number(raw);
      continue;
    }
    args.push(arg);
  }
  return {
    args,
    json,
    ...(from ? { from } : {}),
    ...(requestId ? { requestId } : {}),
    ...(expectsReply ? { expectsReply: true } : {}),
    ...(full ? { full: true } : {}),
    ...(limit ? { limit } : {}),
    ...(task ? { task } : {}),
    ...(error ? { error } : {}),
  };
}

/** `--json` 模式把参数错误也变成稳定 JSON；人类模式继续抛给上层统一打印。 */
export function taskJsonParseError(parsed: ParsedTaskJsonArgs): string | undefined {
  if (!parsed.error) return undefined;
  if (!parsed.json) throw parsed.error;
  process.exitCode = taskApiExitCode(parsed.error);
  return JSON.stringify(taskApiErrorJson(parsed.error));
}

export function taskUsageError(message: string): string {
  const error = new TaskApiClientError("invalid_argument", message, 2);
  process.exitCode = taskApiExitCode(error);
  return JSON.stringify(taskApiErrorJson(error));
}

export async function cmdTaskListJson(keySel?: string, limit?: number): Promise<string> {
  return runJson(() =>
    callTaskApi({ action: "list", ...(limit ? { limit } : {}) }, clientFor(keySel)),
  );
}

export async function cmdTaskShowJson(
  keySel: string | undefined,
  rawId: string,
  full = false,
): Promise<string> {
  return runJson(() =>
    callTaskApi(
      { action: "show", taskId: parseId(rawId), ...(full ? { full: true } : {}) },
      clientFor(keySel),
    ),
  );
}

export async function cmdTaskReplyJson(
  keySel: string | undefined,
  text: string,
  rawId: string | undefined,
  from?: number,
  requestId?: string,
  expectsReply?: boolean,
): Promise<string> {
  return runJson(() => {
    if (!rawId)
      throw new TaskApiClientError("invalid_argument", "task-reply 必须显式给任务编号", 2);
    if (!text.trim()) throw new TaskApiClientError("invalid_argument", "消息正文不能为空", 2);
    return callTaskApi(
      {
        action: "reply",
        taskId: parseId(rawId),
        text,
        ...(from ? { fromTaskId: from } : {}),
        ...(requestId ? { requestId } : {}),
        ...(expectsReply ? { expectsReply: true } : {}),
      },
      { ...clientFor(keySel), ...(from ? { source: "worker" as const, fromTaskId: from } : {}) },
    );
  });
}

export async function cmdTaskReplyHuman(
  keySel: string | undefined,
  text: string,
  rawId: string | undefined,
  from?: number,
  requestId?: string,
  expectsReply?: boolean,
): Promise<string> {
  if (!rawId) throw new TaskApiClientError("invalid_argument", "task-reply 必须显式给任务编号", 2);
  if (!text.trim()) throw new TaskApiClientError("invalid_argument", "消息正文不能为空", 2);
  const res = await callTaskApi(
    {
      action: "reply",
      taskId: parseId(rawId),
      text,
      ...(from ? { fromTaskId: from } : {}),
      ...(requestId ? { requestId } : {}),
      ...(expectsReply ? { expectsReply: true } : {}),
    },
    { ...clientFor(keySel), ...(from ? { source: "worker" as const, fromTaskId: from } : {}) },
  );
  if (!res.ok) throw new TaskApiClientError(res.error.code, res.error.message, 2);
  const data = res.data as TaskApiReplyData;
  const delivery =
    data.delivery === "immediate"
      ? "已直接送达"
      : data.delivery === "resumed"
        ? "已续跑"
        : data.delivery === "steered"
          ? "已实时插话"
          : "已排队";
  return `✅ 已交给 #${data.taskId} 号任务（${delivery}）${data.expectsReply ? "，等它回复" : ""}。`;
}

export async function cmdTaskDispatchJson(
  keySel: string | undefined,
  instruction: string,
  opts: { cwd?: string; agent?: string; requestId?: string } = {},
): Promise<string> {
  return runJson(() =>
    callTaskApi(
      {
        action: "dispatch",
        instruction,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(opts.agent ? { agent: opts.agent } : {}),
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
      },
      clientFor(keySel),
    ),
  );
}

export async function cmdTaskStopJson(
  keySel: string | undefined,
  rawId: string | number | number[] | undefined,
  mode: "stop" | "end" = "end",
): Promise<string> {
  return runJson(() => {
    const client = clientFor(keySel);
    const modeField = mode === "stop" ? ({ mode: "stop" } as const) : {};
    if (Array.isArray(rawId)) {
      if (!rawId.length) throw new TaskApiClientError("invalid_argument", "没有可停止的编号", 2);
      return callTaskApi({ action: "stop", taskIds: rawId, ...modeField }, client);
    }
    const raw = rawId === undefined ? undefined : String(rawId);
    const taskId =
      raw === undefined ? undefined : raw === "all" || raw === "全部" ? "all" : parseId(raw);
    return callTaskApi(
      { action: "stop", ...(taskId !== undefined ? { taskId } : {}), ...modeField },
      client,
    );
  });
}

export async function cmdTaskShow(key: string, rawId: string, full = false): Promise<string> {
  const res = (await callTaskApi(
    { action: "show", taskId: parseId(rawId), ...(full ? { full: true } : {}) },
    clientFor(key),
  )) as {
    data: TaskApiShowData;
  };
  return renderTask(res.data.task);
}

/** 当前 CLI/MCP 进程所属的 WeMind 任务编号；找不到时返回 null，不猜。 */
export function cmdTaskWhoami(sel?: string, explicitTaskId?: number, json = false): string {
  let account: string;
  try {
    account = pickKey(sel);
  } catch (e) {
    const err = new TaskApiClientError(
      "invalid_argument",
      e instanceof Error ? e.message : String(e),
      2,
    );
    if (json) {
      process.exitCode = taskApiExitCode(err);
      return JSON.stringify(taskApiErrorJson(err));
    }
    throw err;
  }

  const envRaw = process.env.WEMIND_TASK_ID?.trim();
  const envNumber = envRaw ? Number(envRaw) : NaN;
  const envAccount = process.env.WECHAT_ACCOUNT?.trim();
  const envTaskId =
    Number.isInteger(envNumber) && envNumber > 0 && (!envAccount || envAccount === account)
      ? envNumber
      : undefined;
  const detected = detectCurrentApplyTask(process.env, account);
  const taskId = explicitTaskId ?? envTaskId ?? detected?.taskId ?? null;

  let viewed: { agent: string; summary?: string; status: string } | undefined;
  if (taskId !== null && account) {
    const inspected = inspectTaskStore(accountDir(account));
    if (inspected.ok) {
      const found = inspected.store.tasks.find((t) => t.id === taskId);
      if (found) {
        viewed = {
          agent: found.agent,
          status: found.status,
          ...(found.summary ? { summary: found.summary } : {}),
        };
      }
    }
  }

  if (json) {
    return JSON.stringify({
      ok: true,
      task_id: taskId,
      account,
      ...viewed,
      ...(taskId === null ? { hint: "用派发消息里的编号；CLI 可加 --task <编号> 显式指定。" } : {}),
    });
  }
  if (taskId === null) {
    return (
      `当前不在 WeMind 任务里（task_id: null）。\n` +
      `用派发消息里的编号；CLI 可加 --task <编号> 显式指定。`
    );
  }
  const lines = [`你是 WeMind 任务 #${taskId}${account ? `（账号 ${account}）` : ""}。`];
  if (viewed) {
    lines.push(`状态：${statusLabel(viewed.status)}`, `Agent：${viewed.agent}`);
    if (viewed.summary) lines.push(`摘要：${viewed.summary}`);
  }
  return lines.join("\n");
}

function renderTask(t: TaskView): string {
  const lines = [
    `任务 #${t.taskId}`,
    `状态：${t.statusLabel}`,
    `Agent：${t.agent}`,
    ...(t.summary ? [`摘要：${t.summary}`] : []),
    `轮次：${t.turns}`,
    `工作目录：${t.cwd ?? "账号默认"}`,
    `排队消息：${t.queuedMessages}`,
    `最近结果：${t.lastOutput ?? "（无）"}`,
  ];
  return lines.join("\n");
}

export function taskJsonRequestForTest(req: TaskApiRequest): TaskApiRequest {
  return req;
}
