import fs from "node:fs";
import path from "node:path";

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

/** 0 = 由系统分配空闲端口；固定端口只用于需要稳定 URL 的客户端。 */
export function controlMcpPort(): number {
  const raw = Number(process.env.WEMIND_CONTROL_PORT);
  if (!Number.isInteger(raw) || raw < 1 || raw > 65_535) return 0;
  return raw;
}

function restrictPerms(filePath: string): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* best-effort */
  }
}

export function writeControlRuntime(dataDir: string, runtime: ControlRuntime): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = controlRuntimePath(dataDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(runtime, null, 2), "utf-8");
  restrictPerms(tmp);
  fs.renameSync(tmp, file);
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
