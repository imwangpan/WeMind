import fs from "node:fs";
import path from "node:path";

/**
 * CLI ↔ daemon 文件通道的公共原语：编号、原子写、目录读、短轮询与清理。
 *
 * 控制桥（`control-inbox/` → `control-out/`）与任务收件箱（`task-inbox/` → `task-out/`）的**业务语义不同**
 * （控制桥必需回执、任务收件箱的回执只是补充），所以不合并通道；这里只收与业务无关的文件协议，
 * 让两套通道共用同一套「不留半截文件 / 坏文件跳过 / 读到即删」的规则。
 *
 * **安全边界**：所有 id 都会拼进文件名，只允许 `[A-Za-z0-9._-]` 且不含 `..`、`:`；
 * 不允许 `../`、盘符或路径分隔符把文件写出目录。
 */

/** 文件 id 只允许安全字符：它直接拼进 `<dir>/<id>.json`，不能让 `../`、盘符或路径分隔符逃出目录。 */
export function isSafeFileId(id: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(id) && !id.includes("..") && !id.includes(":");
}

/** 请求 id：带时间戳（文件名排序即时间序）+ 随机后缀（同一毫秒内不发重）。 */
export function newBridgeId(now: number = Date.now()): string {
  return `${now}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 原子写（临时文件 + rename）：daemon 扫目录时不会读到半截 JSON；写失败清掉临时文件。 */
export function atomicWriteJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf-8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * 读一个通道目录（只认 `*.json`，按文件名升序 = 时间序）；坏 JSON / 读失败给 `value: null`，不抛。
 * 调用方据此丢弃坏文件，绝不让 daemon 去执行半截请求。
 */
export function readJsonDir<T>(dir: string): { file: string; value: T | null }[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  files.sort();
  return files.map((file) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8")) as T;
      return { file, value: raw };
    } catch {
      return { file, value: null };
    }
  });
}

/** 写一个应答文件（原子）；id 不安全就静默不写，避免借文件名覆盖目录外的数据。 */
export function writeBridgeResponse(dir: string, id: string, value: unknown): void {
  if (!isSafeFileId(id)) return;
  atomicWriteJson(path.join(dir, `${id}.json`), value);
}

/** 短轮询等应答：读到即删（目录不留垃圾）；超时返回 null，不把「没等到」当成功。 */
export async function awaitBridgeResponse<T>(
  dir: string,
  id: string,
  timeoutMs: number,
  pollMs = 100,
): Promise<T | null> {
  if (!isSafeFileId(id)) return null;
  const fp = path.join(dir, `${id}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = JSON.parse(fs.readFileSync(fp, "utf-8")) as T;
      try {
        fs.unlinkSync(fp);
      } catch {
        /* ignore */
      }
      return raw;
    } catch {
      /* 还没写完 / 还没到：继续等 */
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, Math.max(1, pollMs)));
  }
}

/** 启动 / 收尾清空通道目录并重建：作废重启前的残留命令（防重放）。 */
export function clearBridgeDirs(dirs: string[]): void {
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.mkdirSync(d, { recursive: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按 mtime 清掉没人再读的旧应答（CLI 崩了/超时放弃留下的）。只删 `*.json`，不碰 `.tmp` 与凭据文件。
 * 正在等的应答刚写完、mtime 很新，保留期远大于 CLI 的等待上限，所以不会被误删。返回删除条数。
 */
export function pruneBridgeResponses(
  dir: string,
  maxAgeMs: number,
  now: number = Date.now(),
): number {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return 0;
  }
  let removed = 0;
  for (const f of files) {
    const p = path.join(dir, f);
    try {
      if (now - fs.statSync(p).mtimeMs > maxAgeMs) {
        fs.unlinkSync(p);
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}
