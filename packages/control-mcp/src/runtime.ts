import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "@wemind/wechat-ilink-core";

export type ControlBackend = {
  url: string;
  token: string;
  source: "env" | "runtime";
};

type RuntimeFile = {
  protocol?: number;
  url?: string;
  token?: string;
};

export function runtimeFilePath(dataDir: string = DATA_DIR): string {
  return process.env.WEMIND_CONTROL_RUNTIME?.trim() || path.join(dataDir, "control-mcp.json");
}

function assertLocalUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`控制 MCP 地址不是合法 URL：${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`控制 MCP 地址必须是 http(s)：${raw}`);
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
export function resolveBackend(
  env: NodeJS.ProcessEnv = process.env,
  dataDir: string = DATA_DIR,
): ControlBackend {
  const envUrl = env.WEMIND_CONTROL_URL?.trim();
  const envToken = env.WEMIND_CONTROL_TOKEN?.trim();
  if (envUrl || envToken) {
    if (!envUrl || !envToken) {
      throw new Error("WEMIND_CONTROL_URL 和 WEMIND_CONTROL_TOKEN 必须同时设置。");
    }
    return { url: assertLocalUrl(envUrl), token: envToken, source: "env" };
  }

  const file = runtimeFilePath(dataDir);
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
  return { url: assertLocalUrl(parsed.url), token: parsed.token, source: "runtime" };
}
