import fs from "node:fs";
import path from "node:path";

import { writeJsonAtomic } from "../shared/io/atomic-json.js";

/**
 * 控制 MCP 的运行时描述：daemon 监听成功后写到账号目录，stdio bridge / 其它本地客户端据此找到地址与令牌。
 *
 * 这是**本机**凭据文件，不是微信账号凭据；仍然按 0600 落盘，避免同机其它用户顺手读到。
 */
export type ControlRuntime = {
  protocol: 1;
  pid: number;
  url: string;
  token: string;
  /** 是否校验 Bearer；`WEMIND_CONTROL_AUTH=0` 时为 false。旧文件缺省按 true。 */
  auth: boolean;
  version: string;
  startedAt: number;
};

export const CONTROL_RUNTIME_FILE = "control-mcp.json";
const CONTROL_PROTOCOL = 1 as const;

export function controlRuntimePath(dataDir: string): string {
  return path.join(dataDir, CONTROL_RUNTIME_FILE);
}

/** 默认开启；`WEMIND_CONTROL_MCP=0` 可显式关掉（排查冲突/不想暴露端口时用）。 */
export function controlMcpEnabled(): boolean {
  return process.env.WEMIND_CONTROL_MCP !== "0";
}

/** 默认校验 Bearer；`WEMIND_CONTROL_AUTH=0` 关闭（只保留 Host/Origin 校验）。 */
export function controlMcpAuthEnabled(): boolean {
  const raw = process.env.WEMIND_CONTROL_AUTH?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/** 0 = 由系统分配空闲端口；固定端口只用于需要稳定 URL 的客户端。 */
export function controlMcpPort(): number {
  const raw = Number(process.env.WEMIND_CONTROL_PORT);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65_535) return 0;
  return raw;
}

export function writeControlRuntime(dataDir: string, runtime: ControlRuntime): void {
  writeJsonAtomic(controlRuntimePath(dataDir), runtime);
}

export function readControlRuntime(dataDir: string): ControlRuntime | null {
  try {
    const raw = fs.readFileSync(controlRuntimePath(dataDir), "utf-8");
    const parsed = JSON.parse(raw) as Partial<ControlRuntime>;
    if (
      parsed.protocol !== CONTROL_PROTOCOL ||
      typeof parsed.pid !== "number" ||
      typeof parsed.url !== "string" ||
      typeof parsed.token !== "string" ||
      !parsed.token
    ) {
      return null;
    }
    return {
      protocol: CONTROL_PROTOCOL,
      pid: parsed.pid,
      url: parsed.url,
      token: parsed.token,
      auth: parsed.auth === false ? false : true,
      version: typeof parsed.version === "string" ? parsed.version : "",
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export function removeControlRuntime(dataDir: string, token?: string): void {
  try {
    // 只删自己写的那份：daemon 重启后新进程可能已经写入了新令牌，旧进程退出时不能把新文件带走。
    if (token) {
      const current = readControlRuntime(dataDir);
      if (!current || current.token !== token) return;
    }
    fs.unlinkSync(controlRuntimePath(dataDir));
  } catch {
    /* best-effort */
  }
}
