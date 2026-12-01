import { createLogger } from "../logging.js";
import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "./account.js";
import { withFileLock, withFileLockAsync } from "./file-lock.js";
const log = createLogger("wechat-ilink-core/allow-from");

/**
 * 登录者白名单（allowFrom）：每账号一份持久化的「允许发消息的 userId 清单」，取代单一 `WECHAT_OWNER_ID` 环境变量白名单。
 * 文件：`<账号数据目录>/allowFrom.json`，格式 `{ version, allowFrom: string[] }`（对齐官方 openclaw-weixin）。
 *
 * 定位是**兜底校验**：微信平台只把发给这个 bot 的消息发送给登录者本人，所以正常用法下清单里只有登录者一个 userId——它防的是「发送范围将来变化 / 把 daemon 接到别的入口」：大脑默认免审批（内置预设各用自己 agent 的开关），任何被接受的发件人都能驱动它在本机执行工具。
 * 配对(pairing)：扫码登录者的 userId 在归档时自动加入(见 manage finalize)；daemon 启动时也会把登录者种入，故现有账号无需手动配置即可继续工作。
 *
 * 各函数可传入指定账号的数据目录 dir（默认当前进程 DATA_DIR），便于 manage 操作非当前账号。
 */

type AllowFromFile = { version: number; allowFrom: string[] };

function filePath(dir: string = DATA_DIR): string {
  return path.join(dir, "allowFrom.json");
}

export function readAllowFrom(dir: string = DATA_DIR): string[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath(dir), "utf-8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return []; // 不存在：正常（daemon 启动会种入本人）
    throw e; // 其它读取错误不能当空清单：否则下一次 add/revoke 会把整张清单覆盖成一个人
  }
  try {
    const j = JSON.parse(raw) as AllowFromFile;
    return Array.isArray(j.allowFrom)
      ? j.allowFrom.filter((x): x is string => typeof x === "string" && !!x)
      : [];
  } catch (e) {
    // 存在但损坏：本清单是安全闸，损坏返回 [] 是 fail-closed（全员锁死），必须可见 → 记日志 + 备份坏文件
    log.warn(`${filePath(dir)} parse failed, backing up: ${String(e)}`);
    try {
      fs.renameSync(filePath(dir), `${filePath(dir)}.corrupt-${Date.now()}`);
    } catch {
      /* best-effort */
    }
    return [];
  }
}

/** 原子写：临时文件 + rename，避免写途崩溃/并发损坏这个安全闸文件。 */
function writeAllowFrom(list: string[], dir: string = DATA_DIR): void {
  fs.mkdirSync(dir, { recursive: true });
  const uniq = [...new Set(list.filter((x) => typeof x === "string" && !!x))];
  const fp = filePath(dir);
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, allowFrom: uniq }, null, 2), "utf-8");
  fs.renameSync(tmp, fp);
}

/** 白名单的跨进程写锁：与账号注册表同类的「读-改-写」，两个终端并发 allow/revoke 时后写者会覆盖前者的变更。 */
function withAllowLock<T>(dir: string, fn: () => T): T {
  return withFileLock(`${filePath(dir)}.lock`, fn, { subject: "登录者白名单" });
}

/** 把某个 userId 加入清单（去重）。返回更新后的清单。 */
export function addAllowFrom(userId: string, dir: string = DATA_DIR): string[] {
  return withAllowLock(dir, () => {
    const list = readAllowFrom(dir);
    if (userId && !list.includes(userId)) list.push(userId);
    writeAllowFrom(list, dir);
    return list;
  });
}

/**
 * 异步版 `addAllowFrom`：给本来就是 async 的调用方（daemon 启动时种入登录者）用，等锁期间不阻塞事件循环。
 * 同步 API 保持不变：CLI 的同步启动路径继续用 `addAllowFrom`。
 */
export async function addAllowFromAsync(userId: string, dir: string = DATA_DIR): Promise<string[]> {
  return withFileLockAsync(
    `${filePath(dir)}.lock`,
    async () => {
      const list = readAllowFrom(dir);
      if (userId && !list.includes(userId)) list.push(userId);
      writeAllowFrom(list, dir);
      return list;
    },
    { subject: "登录者白名单" },
  );
}

/** 从清单里移除某个 userId。返回更新后的清单。 */
export function removeAllowFrom(userId: string, dir: string = DATA_DIR): string[] {
  return withAllowLock(dir, () => {
    const list = readAllowFrom(dir).filter((x) => x !== userId);
    writeAllowFrom(list, dir);
    return list;
  });
}

/** 该 userId 是否在清单里。 */
export function isAllowed(userId: string, dir: string = DATA_DIR): boolean {
  try {
    return !!userId && readAllowFrom(dir).includes(userId);
  } catch (e) {
    // 收消息时读不出来：只放行登录者（owner 判断在调用方），并告警，绝不把空清单当成配置。
    log.warn(`${filePath(dir)} read failed: ${String(e)}`);
    return false;
  }
}
