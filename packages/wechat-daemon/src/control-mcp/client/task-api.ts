import http from "node:http";
import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import type {
  TaskApiErrorCode,
  TaskApiFailure,
  TaskApiRequest,
  TaskApiResponse,
} from "../shared/task-api.js";
import { TASK_API_PATH } from "../shared/task-api.js";
import { CONTROL_RUNTIME_FILE, type ControlRuntime } from "../shared/protocol.js";
import { readControlRuntimeFile } from "../shared/runtime.js";

export class TaskApiClientError extends Error {
  readonly code: TaskApiErrorCode;
  readonly retryable: boolean;
  readonly exitCode: number;

  constructor(code: TaskApiErrorCode, message: string, exitCode = 3, retryable = false) {
    super(message);
    this.name = "TaskApiClientError";
    this.code = code;
    this.exitCode = exitCode;
    this.retryable = retryable;
  }
}

type ClientOptions = {
  key: string;
  /** 覆盖账号目录（如 WECHAT_DATA_DIR），用于非默认数据目录里的 daemon。 */
  dataDir?: string;
  source?: "brain" | "worker" | "external";
  fromTaskId?: number;
  timeoutMs?: number;
};

function envSource(): ClientOptions["source"] {
  // CLI 在 worker 进程里读 WEMIND_TASK_ROLE；WEMIND_CONTROL_ROLE 保留给旧环境兼容。
  // 两者分开是为了不把 stdio proxy 的角色变量放进 worker 进程环境，避免子进程被误判成内部 worker。
  const raw = process.env.WEMIND_TASK_ROLE?.trim() || process.env.WEMIND_CONTROL_ROLE?.trim();
  const role = raw?.toLowerCase();
  return role === "brain" || role === "worker" || role === "external" ? role : undefined;
}

function runtimeFor(key: string, dataDir?: string): ControlRuntime {
  const file = path.join(dataDir ?? accountDir(key), CONTROL_RUNTIME_FILE);
  const runtime = readControlRuntimeFile(file);
  if (!runtime) {
    throw new TaskApiClientError(
      "daemon_unavailable",
      `账号 ${key} 的 daemon 没在运行（找不到 ${file}）。先运行 wemind start ${key}。`,
    );
  }
  if (!pidAlive(runtime.pid)) {
    throw new TaskApiClientError(
      "daemon_unavailable",
      `账号 ${key} 的 daemon 进程 ${runtime.pid} 已退出。先运行 wemind start ${key}。`,
    );
  }
  return runtime;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function apiUrl(runtime: ControlRuntime): string {
  if (runtime.apiUrl) return runtime.apiUrl;
  try {
    const u = new URL(runtime.url);
    return `${u.protocol}//${u.host}${TASK_API_PATH}`;
  } catch {
    throw new TaskApiClientError("daemon_unavailable", `控制地址不合法：${runtime.url}`);
  }
}

function failureToError(res: TaskApiFailure): TaskApiClientError {
  const code = res.error.code;
  const exitCode =
    code === "daemon_unavailable" || code === "daemon_too_old"
      ? 3
      : code === "invalid_argument"
        ? 2
        : code === "internal_error"
          ? 4
          : 1;
  return new TaskApiClientError(code, res.error.message, exitCode, res.error.retryable);
}

function requestJson(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: "POST", headers: { ...headers, "content-type": "application/json" } },
      (res) => {
        let text = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          text += chunk;
          if (text.length > 1024 * 1024) req.destroy(new Error("response too large"));
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

export async function callTaskApi(
  req: TaskApiRequest,
  opts: ClientOptions,
): Promise<TaskApiResponse<unknown>> {
  const runtime = runtimeFor(opts.key, opts.dataDir);
  const source = opts.source ?? envSource();
  const body = JSON.stringify(req);
  let result: { status: number; text: string };
  try {
    result = await requestJson(
      apiUrl(runtime),
      body,
      {
        authorization: `Bearer ${runtime.token}`,
        ...(source && source !== "external" ? { "x-wemind-source": source } : {}),
        ...(opts.fromTaskId ? { "x-wemind-task-id": String(opts.fromTaskId) } : {}),
      },
      opts.timeoutMs ?? 8_000,
    );
  } catch (e) {
    throw new TaskApiClientError(
      "daemon_unavailable",
      `连接 daemon 失败：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    if (result.status === 401 || result.status === 403) {
      throw new TaskApiClientError(
        "daemon_unavailable",
        "控制令牌已失效（daemon 可能刚重启）。先运行 wemind start 后再试。",
      );
    }
    if (result.status === 404) {
      throw new TaskApiClientError(
        "daemon_too_old",
        "当前 daemon 不支持任务 API（可能是旧版本）。请升级并重启 daemon。",
      );
    }
    throw new TaskApiClientError("internal_error", "daemon 返回了非 JSON 响应。", 4);
  }
  if (result.status === 401 || result.status === 403) {
    throw new TaskApiClientError(
      "daemon_unavailable",
      "控制令牌已失效（daemon 可能刚重启）。先运行 wemind start 后再试。",
    );
  }
  if (!parsed || typeof parsed !== "object" || !("schemaVersion" in parsed)) {
    if (result.status === 404) {
      throw new TaskApiClientError(
        "daemon_too_old",
        "当前 daemon 不支持任务 API（可能是旧版本）。请升级并重启 daemon。",
      );
    }
    throw new TaskApiClientError("internal_error", "daemon 返回了不认识的任务响应。", 4);
  }
  const res = parsed as TaskApiResponse<unknown>;
  if (!res.ok) throw failureToError(res);
  return res;
}

export function taskApiErrorJson(e: unknown): {
  schemaVersion: 1;
  ok: false;
  error: { code: TaskApiErrorCode; message: string; retryable: boolean };
  meta: { generatedAt: number; source: "cli" };
} {
  const err =
    e instanceof TaskApiClientError
      ? e
      : new TaskApiClientError("internal_error", e instanceof Error ? e.message : String(e), 4);
  return {
    schemaVersion: 1,
    ok: false,
    error: { code: err.code, message: err.message, retryable: err.retryable },
    meta: { generatedAt: Date.now(), source: "cli" },
  };
}

export function taskApiExitCode(e: unknown): number {
  return e instanceof TaskApiClientError ? e.exitCode : 4;
}
