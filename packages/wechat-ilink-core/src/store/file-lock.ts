import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * 跨进程文件锁：保护「读-改-写」型 JSON 文件（账号注册表、登录者白名单）。
 * 原子写只保证单次写入不撕裂，不能串行两个进程的「先读旧值再写回」——后写者会用旧快照覆盖前一个。
 * 锁文件用 `wx` 原子创建；持有者崩溃留下的陈旧锁（默认 >10s）自动清理；等不到就报错让用户重试，**不**退化成无锁写。
 *
 * 同步版给 CLI 的同步启动路径用；异步版给本来就是 async 的调用方用——等待期间不阻塞事件循环。
 * 两版共用同一把锁文件与同一个 token 规则，同一进程里同步/异步调用也能互斥。
 */
export type FileLockOptions = {
  /** 等锁上限（毫秒）。 */
  waitMs?: number;
  /** 超过这个年龄的锁视为持有者已崩溃。 */
  staleMs?: number;
  /** 报错时的主语，例如「账号注册表」。 */
  subject?: string;
};

export type FileLockAsyncOptions = {
  /** 等锁上限（毫秒）；与同步版的 `waitMs` 同义。 */
  timeoutMs?: number;
  /** 超过这个年龄的锁视为持有者已崩溃。 */
  staleMs?: number;
  /** 报错时的主语，例如「登录者白名单」。 */
  subject?: string;
};

export class FileLockTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileLockTimeoutError";
  }
}

/** Atomics.wait 同步等待，不占 CPU，也不引入异步时序。 */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function timeoutMessage(subject: string, lockFile: string): string {
  return `${subject}正被另一个 wemind 进程修改（锁文件 ${lockFile}）；请稍后重试。若确认没有其它 wemind 在跑，可删除该锁文件。`;
}

/** 尝试拿锁一次；非 EEXIST 的失败（权限/磁盘）直接抛，不能当成「有人在用」继续等。 */
function tryAcquire(lockFile: string, token: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(lockFile, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        /* ignore */
      }
    }
    if ((e as NodeJS.ErrnoException)?.code !== "EEXIST")
      throw e instanceof Error ? e : new Error(String(e));
    return false;
  }
}

/** 只清理自己确认过期的锁：先改名，避免两个等待者同时 unlink 掉对方刚拿到的新锁。 */
function claimStaleLock(lockFile: string): boolean {
  const stale = `${lockFile}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    fs.renameSync(lockFile, stale);
    fs.unlinkSync(stale);
    return true;
  } catch {
    return false;
  }
}

/** 只删自己持有的锁：锁已被别人接管就不动。 */
function releaseLock(lockFile: string, token: string): void {
  try {
    const held = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { token?: string };
    if (held.token === token) fs.unlinkSync(lockFile);
  } catch {
    /* 已被清理或已被别人接管：忽略 */
  }
}

export function withFileLock<T>(lockFile: string, fn: () => T, opts: FileLockOptions = {}): T {
  const waitMs = opts.waitMs ?? 5000;
  const staleMs = opts.staleMs ?? 10_000;
  const subject = opts.subject ?? lockFile;
  const token = randomUUID();
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (tryAcquire(lockFile, token)) break;
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > staleMs && claimStaleLock(lockFile)) continue;
    } catch {
      continue; // 锁刚被释放：立即重试
    }
    if (Date.now() >= deadline) throw new Error(timeoutMessage(subject, lockFile));
    sleepSync(50);
  }
  try {
    return fn();
  } finally {
    releaseLock(lockFile, token);
  }
}

/**
 * 异步版：规则与同步版完全一致（同一把锁文件、同一个 token、同样的陈旧锁清理），
 * 但等待用 `setTimeout`，不阻塞事件循环。超时抛 `FileLockTimeoutError`，调用方自己决定是否重试。
 */
export async function withFileLockAsync<T>(
  lockFile: string,
  fn: () => Promise<T>,
  opts: FileLockAsyncOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 10_000;
  const subject = opts.subject ?? lockFile;
  const token = randomUUID();
  await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tryAcquire(lockFile, token)) break;
    try {
      const st = await fs.promises.stat(lockFile);
      if (Date.now() - st.mtimeMs > staleMs && claimStaleLock(lockFile)) continue;
    } catch {
      continue; // 锁刚被释放：立即重试
    }
    if (Date.now() >= deadline) throw new FileLockTimeoutError(timeoutMessage(subject, lockFile));
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await fn();
  } finally {
    releaseLock(lockFile, token);
  }
}
