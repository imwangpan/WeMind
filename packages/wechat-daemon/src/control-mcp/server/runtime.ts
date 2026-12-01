import fs from "node:fs";

import { writeJsonAtomic } from "../../shared/io/atomic-json.js";
import { controlRuntimePath, readControlRuntime as readRuntime } from "../shared/runtime.js";
import type { ControlRuntime } from "../shared/protocol.js";

export { controlRuntimePath, readControlRuntime } from "../shared/runtime.js";

/** 默认开启；`WEMIND_CONTROL_MCP=0` 可显式关掉（排查冲突/不想暴露端口时用）。 */
export function controlMcpEnabled(): boolean {
  const raw = process.env.WEMIND_CONTROL_MCP?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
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

export function removeControlRuntime(dataDir: string, token?: string): void {
  try {
    // 只删自己写的那份：daemon 重启后新进程可能已经写入了新令牌，旧进程退出时不能把新文件带走。
    if (token) {
      const current = readRuntime(dataDir);
      if (!current || current.token !== token) return;
    }
    fs.unlinkSync(controlRuntimePath(dataDir));
  } catch {
    /* best-effort */
  }
}
