import fs from "node:fs";
import path from "node:path";

import { CONTROL_PROTOCOL, CONTROL_RUNTIME_FILE, type ControlRuntime } from "./protocol.js";

export function controlRuntimePath(dataDir: string): string {
  return path.join(dataDir, CONTROL_RUNTIME_FILE);
}

export function readControlRuntimeFile(file: string): ControlRuntime | null {
  try {
    const raw = fs.readFileSync(file, "utf-8");
    const parsed = JSON.parse(raw) as Partial<ControlRuntime>;
    if (
      parsed.protocol !== CONTROL_PROTOCOL ||
      typeof parsed.url !== "string" ||
      !parsed.url ||
      typeof parsed.token !== "string" ||
      !parsed.token
    ) {
      return null;
    }
    return {
      protocol: CONTROL_PROTOCOL,
      // 旧版 proxy 只依赖 url/token；pid 缺失时按 0 处理，账号发现会把它当作过期文件。
      pid:
        typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : 0,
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

export function readControlRuntime(dataDir: string): ControlRuntime | null {
  return readControlRuntimeFile(controlRuntimePath(dataDir));
}
