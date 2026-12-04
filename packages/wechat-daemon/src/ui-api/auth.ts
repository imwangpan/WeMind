import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeJsonAtomic } from "../shared/io/atomic-json.js";
import type { UiRuntime } from "./types.js";

export const UI_RUNTIME_FILE = "ui.json";

/** 默认开启；`WEMIND_UI=0` 可临时关掉本地 UI API。 */
export function uiApiEnabled(): boolean {
  const raw = process.env.WEMIND_UI?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/** 默认校验 Bearer；`WEMIND_UI_AUTH=0` 关闭（仍保留 Host/Origin 校验）。 */
export function uiAuthEnabled(): boolean {
  const raw = process.env.WEMIND_UI_AUTH?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/** 0 = 系统分配空闲端口；固定端口只用于需要稳定 URL 的场景。 */
export function uiPort(): number {
  const raw = Number(process.env.WEMIND_UI_PORT);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65_535) return 0;
  return raw;
}

export function uiRuntimePath(dataDir: string): string {
  return path.join(dataDir, UI_RUNTIME_FILE);
}

export function writeUiRuntime(dataDir: string, runtime: UiRuntime): void {
  writeJsonAtomic(uiRuntimePath(dataDir), runtime);
}

export function removeUiRuntime(dataDir: string, token?: string): void {
  try {
    if (token) {
      const current = readUiRuntime(dataDir);
      if (!current || current.token !== token) return;
    }
    fs.unlinkSync(uiRuntimePath(dataDir));
  } catch {
    /* best-effort：退出时删不掉旧文件也不影响 daemon */
  }
}

/** 读 ui.json；缺文件/坏 JSON/字段不完整都返回 null。 */
export function readUiRuntime(dataDir: string): UiRuntime | null {
  try {
    const raw = JSON.parse(fs.readFileSync(uiRuntimePath(dataDir), "utf-8")) as Partial<UiRuntime>;
    if (
      raw?.version !== 1 ||
      typeof raw.pid !== "number" ||
      !Number.isInteger(raw.pid) ||
      typeof raw.port !== "number" ||
      !Number.isInteger(raw.port) ||
      typeof raw.token !== "string" ||
      !raw.token ||
      typeof raw.startedAt !== "string"
    ) {
      return null;
    }
    return {
      version: 1,
      pid: raw.pid,
      port: raw.port,
      token: raw.token,
      startedAt: raw.startedAt,
    };
  } catch {
    return null;
  }
}

export function newUiToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/** 常量时间比较，长度不同直接判否。 */
export function tokenEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** Host 只允许本机名；缺 Host 也放行（curl / 本地客户端可能不带）。 */
export function allowedHost(host: string | undefined): boolean {
  if (!host) return true;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/** Origin 只允许本机页面；缺 Origin（TUI/curl）放行，跨站浏览器请求拒绝。 */
export function allowedOrigin(origin: string | undefined, allowNull = true): boolean {
  if (!origin) return true;
  if (origin === "null") return allowNull;
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    return false;
  }
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/** 从 `Authorization: Bearer <token>` 取 token；没有或格式不对返回 null。 */
export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}
