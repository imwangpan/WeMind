import {
  callTaskApi,
  taskApiErrorJson,
  taskApiExitCode,
  TaskApiClientError,
} from "../../control-mcp/client/task-api.js";
import type {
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
  error?: TaskApiClientError;
};

export function parseTaskJsonArgs(rest: string[]): ParsedTaskJsonArgs {
  let json = false;
  let from: number | undefined;
  let requestId: string | undefined;
  let expectsReply = false;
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
    args.push(arg);
  }
  return {
    args,
    json,
    ...(from ? { from } : {}),
    ...(requestId ? { requestId } : {}),
    ...(expectsReply ? { expectsReply: true } : {}),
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

export async function cmdTaskListJson(keySel?: string): Promise<string> {
  return runJson(() => callTaskApi({ action: "list" }, { key: keyFor(keySel) }));
}

export async function cmdTaskShowJson(
  keySel: string | undefined,
  rawId: string,
  full = false,
): Promise<string> {
  return runJson(() =>
    callTaskApi(
      { action: "show", taskId: parseId(rawId), ...(full ? { full: true } : {}) },
      { key: keyFor(keySel) },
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
      { key: keyFor(keySel), ...(from ? { source: "worker" as const, fromTaskId: from } : {}) },
    );
  });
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
      { key: keyFor(keySel) },
    ),
  );
}

export async function cmdTaskStopJson(
  keySel: string | undefined,
  rawId: string | number | number[] | undefined,
): Promise<string> {
  return runJson(() => {
    const key = keyFor(keySel);
    if (Array.isArray(rawId)) {
      if (!rawId.length) throw new TaskApiClientError("invalid_argument", "没有可结束的编号", 2);
      return callTaskApi({ action: "stop", taskIds: rawId }, { key });
    }
    const raw = rawId === undefined ? undefined : String(rawId);
    const taskId =
      raw === undefined ? undefined : raw === "all" || raw === "全部" ? "all" : parseId(raw);
    return callTaskApi({ action: "stop", ...(taskId !== undefined ? { taskId } : {}) }, { key });
  });
}

export async function cmdTaskShow(key: string, rawId: string): Promise<string> {
  const res = (await callTaskApi({ action: "show", taskId: parseId(rawId) }, { key })) as {
    data: TaskApiShowData;
  };
  return renderTask(res.data.task);
}

function renderTask(t: TaskView): string {
  const lines = [
    `任务 #${t.taskId}`,
    `状态：${t.statusLabel}`,
    `Agent：${t.agent}`,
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
