import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { DATA_DIR, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { CONTROL_RUNTIME_FILE, type ControlRuntime } from "../shared/protocol.js";
import { readControlRuntimeFile } from "../shared/runtime.js";

export type ControlBackend = {
  protocol: 1;
  url: string;
  token: string;
  source: "env" | "runtime";
};

type RuntimeCandidate = {
  dir: string;
  runtime: ControlRuntime;
};

/**
 * 账号发现不能先猜默认账号：默认账号存在但没有 runtime 时，真正在跑的常常是另一个账号。
 *
 * 顺序：显式 WECHAT_DATA_DIR → WECHAT_ACCOUNT → 扫描各账号的 control-mcp.json，
 * 用 pid 存活情况筛掉明显过期的文件；只有一个活着就用它，多个活着要求显式 `--key`。
 * 完全不猜「多个同时运行」的 winner，避免把请求发给错误账号。
 */
function defaultKeyIn(root: string): string | undefined {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(root, "accounts.json"), "utf-8")) as {
      default?: string;
      accounts?: Record<string, unknown>;
    };
    if (reg.default && reg.accounts?.[reg.default]) return reg.default;
    return Object.keys(reg.accounts ?? {})[0];
  } catch {
    return undefined;
  }
}

function runtimePidAlive(runtime: ControlRuntime): boolean {
  if (!Number.isInteger(runtime.pid) || runtime.pid <= 0) return false;
  try {
    process.kill(runtime.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runtimeCandidates(root: string): RuntimeCandidate[] {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const dir = path.join(root, entry.name);
        const runtime = readControlRuntimeFile(path.join(dir, CONTROL_RUNTIME_FILE));
        return runtime ? [{ dir, runtime }] : [];
      });
  } catch {
    return [];
  }
}

export function resolveAccountDataDir(
  env: NodeJS.ProcessEnv = process.env,
  root: string = WEMIND_ROOT,
): string {
  const explicit = env.WECHAT_DATA_DIR?.trim();
  if (explicit) return explicit;
  const key = env.WECHAT_ACCOUNT?.trim();
  if (key) return path.join(root, key);

  const candidates = runtimeCandidates(root);
  const live = candidates.filter((candidate) => runtimePidAlive(candidate.runtime));
  const names = (list: RuntimeCandidate[]): string =>
    list.map((candidate) => path.basename(candidate.dir)).join("、");
  if (live.length === 1) return live[0]!.dir;
  if (live.length > 1) {
    throw new Error(
      `发现多个账号的控制 MCP 正在运行：${names(live)}。请用 --key <key|label> 指定账号，或设置 WECHAT_ACCOUNT/WECHAT_DATA_DIR。`,
    );
  }
  if (candidates.length === 1) return candidates[0]!.dir;
  if (candidates.length > 1) {
    throw new Error(
      `发现 ${candidates.length} 个 control-mcp.json（${names(candidates)}），但对应 daemon 都没有在运行。请先 wemind start <key>，或用 --key 指定账号。`,
    );
  }
  const fallback = defaultKeyIn(root);
  return fallback ? path.join(root, fallback) : DATA_DIR;
}

/** `WEMIND_CONTROL_RUNTIME` 优先；否则读账号目录下的 `control-mcp.json`。 */
export function proxyRuntimePath(dataDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.WEMIND_CONTROL_RUNTIME?.trim();
  if (override) return override;
  return path.join(dataDir ?? resolveAccountDataDir(env), CONTROL_RUNTIME_FILE);
}

function assertLocalUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`控制 MCP 地址不是合法 URL：${raw}`);
  }
  if (url.protocol !== "http:") {
    throw new Error(`控制 MCP 目前只支持本机 http 地址：${raw}`);
  }
  const host = url.hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new Error(`控制 MCP 目前只允许本机地址，收到：${host}`);
  }
  return url.toString();
}

/**
 * 探活 daemon：`/health` 不要求 token，但必须返回同一 pid，避免端口复用或旧文件误判。
 * 只给 print-config 的 HTTP 路径使用；proxy 自己会在首次工具调用时连接并报错。
 */
export async function probeControlRuntime(
  runtime: ControlRuntime,
  timeoutMs = 1_500,
): Promise<boolean> {
  let health: URL;
  try {
    health = new URL(assertLocalUrl(runtime.url));
  } catch {
    return false;
  }
  health.pathname = "/health";
  health.search = "";
  health.hash = "";
  return new Promise((resolve) => {
    const req = http.get(health, { headers: { accept: "application/json" } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(false);
        return;
      }
      let raw = "";
      res.setEncoding("utf-8");
      res.on("data", (chunk: string) => {
        raw += chunk;
        if (raw.length > 64 * 1024) {
          req.destroy();
          resolve(false);
        }
      });
      res.on("end", () => {
        try {
          const body = JSON.parse(raw) as { ok?: unknown; protocol?: unknown; pid?: unknown };
          resolve(body.ok === true && body.protocol === 1 && body.pid === runtime.pid);
        } catch {
          resolve(false);
        }
      });
      res.on("error", () => resolve(false));
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on("error", () => resolve(false));
  });
}

/**
 * 找到运行中的 daemon 控制端点。
 *
 * 优先 `WEMIND_CONTROL_URL` + `WEMIND_CONTROL_TOKEN`（测试/固定端口用），否则读 daemon 写的
 * `control-mcp.json`。文件不存在说明 daemon 没在跑，直接给出可操作的提示。
 */
export function resolveProxyBackend(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): ControlBackend {
  const envUrl = env.WEMIND_CONTROL_URL?.trim();
  const envToken = env.WEMIND_CONTROL_TOKEN?.trim();
  if (envUrl || envToken) {
    if (!envUrl || !envToken) {
      throw new Error("WEMIND_CONTROL_URL 和 WEMIND_CONTROL_TOKEN 必须同时设置。");
    }
    return { protocol: 1, url: assertLocalUrl(envUrl), token: envToken, source: "env" };
  }

  const file = proxyRuntimePath(dataDir, env);
  const parsed = readControlRuntimeFile(file);
  if (!parsed) {
    throw new Error(
      `找不到或无法读取 ${file}：WeMind daemon 没有在运行，或这个账号还没启动。先运行 "wemind start"，再启动本 MCP server。`,
    );
  }
  if (parsed.pid > 0 && !runtimePidAlive(parsed)) {
    throw new Error(
      `${file} 记录的 daemon 进程 ${parsed.pid} 已不在：先运行 "wemind start"，再重试本次工具调用。`,
    );
  }
  return {
    protocol: 1,
    url: assertLocalUrl(parsed.url),
    token: parsed.token,
    source: "runtime",
  };
}

/**
 * proxy 启动/重连用：在文件校验之后再做一次 /health，确认 pid 和端口仍然属于同一个 daemon。
 * 只用于 runtime 来源；显式 URL+TOKEN 是测试/固定端口用法，不探活。
 */
export async function resolveProxyBackendLive(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
): Promise<ControlBackend> {
  const backend = resolveProxyBackend(env, dataDir);
  if (backend.source === "env") return backend;
  const parsed = readControlRuntimeFile(proxyRuntimePath(dataDir, env));
  if (!parsed || !(await probeControlRuntime(parsed))) {
    throw new Error(
      `控制 MCP 端点没有响应（${backend.url}）：daemon 可能已退出或换了端口。先运行 "wemind start"，再重试。`,
    );
  }
  return backend;
}
