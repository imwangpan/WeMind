import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { writeFileAtomic, writeJsonAtomic } from "../../shared/io/atomic-json.js";

/**
 * 全局控制 MCP hub 的状态文件协议。
 */
export const HUB_PROTOCOL = 1 as const;
export const CONTROL_HUB_FILE = "control-hub.json";
export const CONTROL_HUB_TOKEN_FILE = "control-hub.token";
export const HUB_DEFAULT_PORT = 8777;
export const HUB_MCP_PATH = "/mcp";
export const HUB_HEALTH_PATH = "/health";

export type ControlHubRuntime = {
  protocol: typeof HUB_PROTOCOL;
  url: string;
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: number;
};

export function hubStatePath(root: string = WEMIND_ROOT): string {
  return path.join(root, CONTROL_HUB_FILE);
}

export function hubTokenPath(root: string = WEMIND_ROOT): string {
  return path.join(root, CONTROL_HUB_TOKEN_FILE);
}

/** 读独立持久化的 hub token；旧版本只有 runtime 文件时回退读它。 */
export function readHubToken(root: string = WEMIND_ROOT): string | null {
  try {
    const token = fs.readFileSync(hubTokenPath(root), "utf-8").trim();
    if (token) return token;
  } catch {
    /* 文件不存在或不可读 */
  }
  return readHubRuntime(root)?.token ?? null;
}

export function writeHubToken(token: string, root: string = WEMIND_ROOT): void {
  writeFileAtomic(hubTokenPath(root), `${token}\n`);
  try {
    fs.chmodSync(hubTokenPath(root), 0o600);
  } catch {
    /* Windows 上 chmod 可能不支持 */
  }
}

/** 首次启动生成 token 并落盘；之后所有重启、升级都复用同一个 token。 */
export function ensureHubToken(root: string = WEMIND_ROOT): string {
  const existing = readHubToken(root);
  if (existing) {
    // 旧版本只在 runtime 文件里存 token；补写独立文件，之后停止 hub 也不会丢。
    try {
      if (!fs.readFileSync(hubTokenPath(root), "utf-8").trim()) {
        writeHubToken(existing, root);
      }
    } catch {
      writeHubToken(existing, root);
    }
    return existing;
  }
  const token = randomBytes(32).toString("hex");
  try {
    // 并发首次启动时只允许一个进程创建成功，其余进程复用同一份 token。
    const fd = fs.openSync(hubTokenPath(root), "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${token}\n`);
    } finally {
      fs.closeSync(fd);
    }
    return token;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      const raced = readHubToken(root);
      if (raced) return raced;
    }
    writeHubToken(token, root);
    return token;
  }
}

export function readHubRuntime(root: string = WEMIND_ROOT): ControlHubRuntime | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(hubStatePath(root), "utf-8"),
    ) as Partial<ControlHubRuntime>;
    if (
      parsed.protocol !== HUB_PROTOCOL ||
      typeof parsed.url !== "string" ||
      !parsed.url ||
      typeof parsed.token !== "string" ||
      !parsed.token ||
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    return {
      protocol: HUB_PROTOCOL,
      url: parsed.url,
      port: typeof parsed.port === "number" ? parsed.port : 0,
      token: parsed.token,
      pid: parsed.pid,
      version: typeof parsed.version === "string" ? parsed.version : "",
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export function writeHubRuntime(runtime: ControlHubRuntime, root: string = WEMIND_ROOT): void {
  writeJsonAtomic(hubStatePath(root), runtime);
  try {
    fs.chmodSync(hubStatePath(root), 0o600);
  } catch {
    /* Windows 上 chmod 可能不支持 */
  }
}

export function removeHubRuntime(root: string = WEMIND_ROOT, pid?: number): void {
  try {
    const current = readHubRuntime(root);
    if (pid && current && current.pid !== pid) return;
    fs.unlinkSync(hubStatePath(root));
  } catch {
    /* best-effort */
  }
}

export function hubPortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.WEMIND_CONTROL_HUB_PORT ?? process.env.WEMIND_CONTROL_HUB_PORT);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 65_535) return raw;
  return HUB_DEFAULT_PORT;
}
