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
export const CONTROL_HUB_PORT_FILE = "control-hub.port";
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

export function hubPortPath(root: string = WEMIND_ROOT): string {
  return path.join(root, CONTROL_HUB_PORT_FILE);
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

function readHubTokenFile(root: string): string | null {
  try {
    const token = fs.readFileSync(hubTokenPath(root), "utf-8").trim();
    return token || null;
  } catch {
    return null;
  }
}

/**
 * 首次启动生成 token 并落盘；之后所有重启、升级都复用同一个 token。
 * 并发首次启动时先把完整内容写进临时文件，再用硬链接原子发布：
 * 别人要么看不到 token 文件，要么看到的就是完整内容，不会读到空文件后各生成一份。
 */
export function ensureHubToken(root: string = WEMIND_ROOT): string {
  const existing = readHubToken(root);
  if (existing) {
    // 旧版本只在 runtime 文件里存 token；补写独立文件，之后停止 hub 也不会丢。
    if (!readHubTokenFile(root)) writeHubToken(existing, root);
    return existing;
  }
  const target = hubTokenPath(root);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = randomBytes(32).toString("hex");
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let linked = false;
    try {
      fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
      try {
        fs.linkSync(tmp, target);
        linked = true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          // exFAT/FAT32 及部分网络盘不支持硬链接：回退到独占创建（不覆盖已有文件，语义相同）。
          try {
            const fd = fs.openSync(target, "wx", 0o600);
            try {
              fs.writeFileSync(fd, `${token}\n`);
            } finally {
              fs.closeSync(fd);
            }
            linked = true;
          } catch (fallbackError) {
            if ((fallbackError as NodeJS.ErrnoException).code !== "EEXIST") throw fallbackError;
          }
        }
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* best-effort */
      }
    }
    if (linked) {
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        /* Windows 上 chmod 可能不支持 */
      }
      return token;
    }
    const raced = readHubTokenFile(root);
    if (raced) return raced;
    // 文件存在但内容为空（旧版本崩溃留下的空文件）：删掉后重试一次。
    try {
      const st = fs.statSync(target);
      if (st.isFile() && st.size === 0) fs.unlinkSync(target);
    } catch {
      /* 可能刚被另一个进程替换，下一轮重试 */
    }
  }
  const final = readHubToken(root);
  if (final) return final;
  throw new Error(`无法初始化控制 MCP hub token：${target}`);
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

export function explicitHubPortFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
  // 默认读本进程环境；这里直接写 process.env.XXX，文档生成器才能识别并保留该变量条目。
  const text =
    env === process.env
      ? process.env.WEMIND_CONTROL_HUB_PORT?.trim()
      : env.WEMIND_CONTROL_HUB_PORT?.trim();
  if (!text) return null;
  const raw = Number(text);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 65_535) return raw;
  return null;
}

export function hubPortFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  return explicitHubPortFromEnv(env) ?? HUB_DEFAULT_PORT;
}

/** 记住 hub 最近一次实际监听的端口；hub 停止后配置比对仍能还原同一个 URL。 */
export function readHubPort(root: string = WEMIND_ROOT): number | null {
  try {
    const raw = Number(fs.readFileSync(hubPortPath(root), "utf-8").trim());
    if (Number.isInteger(raw) && raw >= 1 && raw <= 65_535) return raw;
  } catch {
    /* 文件不存在或损坏 */
  }
  return null;
}

export function writeHubPort(port: number, root: string = WEMIND_ROOT): void {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return;
  writeFileAtomic(hubPortPath(root), `${port}\n`);
}
