import fs from "node:fs";
import path from "node:path";

import { DATA_DIR, WEMIND_ROOT, accountDir, getDefaultKey } from "@wemind/wechat-ilink-core";

import type { ControlRuntime } from "../shared/protocol.js";

export type ControlBackend = {
  protocol: 1;
  url: string;
  token: string;
  source: "env" | "runtime";
};

type RuntimeFile = Partial<ControlRuntime>;

/**
 * daemon 通常用账号 key 启动，`DATA_DIR` 的默认值 `default` 往往不是正在跑的那个账号。
 *
 * 查找顺序：显式 WECHAT_DATA_DIR → WECHAT_ACCOUNT / accounts.json 的默认账号 →
 * 唯一一个写了 control-mcp.json 的账号目录 → DATA_DIR（最后只用于给出可读错误）。
 */
function defaultDataDir(env: NodeJS.ProcessEnv): string {
  const explicit = env.WECHAT_DATA_DIR?.trim();
  if (explicit) return explicit;
  const key = env.WECHAT_ACCOUNT?.trim() || getDefaultKey();
  if (key) return accountDir(key);
  try {
    const found = fs
      .readdirSync(WEMIND_ROOT, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          fs.existsSync(path.join(WEMIND_ROOT, entry.name, "control-mcp.json")),
      )
      .map((entry) => path.join(WEMIND_ROOT, entry.name));
    if (found.length === 1) return found[0]!;
  } catch {
    /* registry 不存在或目录不可读时回落到 DATA_DIR，让错误信息至少指向一个具体路径 */
  }
  return DATA_DIR;
}

/** `WEMIND_CONTROL_RUNTIME` 优先；否则读账号目录下的 `control-mcp.json`。 */
export function proxyRuntimePath(dataDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.WEMIND_CONTROL_RUNTIME?.trim();
  if (override) return override;
  return path.join(dataDir ?? defaultDataDir(env), "control-mcp.json");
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
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    throw new Error(
      `找不到 ${file}：WeMind daemon 没有在运行，或这个账号还没启动。先运行 "wemind start"，再启动本 MCP server。`,
    );
  }
  let parsed: RuntimeFile;
  try {
    parsed = JSON.parse(raw) as RuntimeFile;
  } catch {
    throw new Error(`${file} 内容不是合法 JSON；等 daemon 重新启动后会重写。`);
  }
  if (parsed.protocol !== 1 || !parsed.url || !parsed.token) {
    throw new Error(`${file} 缺少 url/token/protocol；等 daemon 重新启动后会重写。`);
  }
  return {
    protocol: 1,
    url: assertLocalUrl(parsed.url),
    token: parsed.token,
    source: "runtime",
  };
}
