import fs from "node:fs";
import path from "node:path";
import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

export type ApplyKind = "rebuild" | "upgrade";

export type ApplyPackage = {
  name: string;
  dir: string;
  distDir: string;
  stagedDir: string;
  backupDir: string;
  hadDist: boolean;
};

export type ApplyNpmPlan = {
  root: string;
  prefix?: string;
  tag: string;
  oldVersion: string;
  targetVersion?: string;
  tui?: {
    oldVersion: string;
    targetVersion?: string;
  };
};

export type ApplyPlan = {
  version: 1;
  id: string;
  kind: ApplyKind;
  createdAt: number;
  delaySec: number;
  force: boolean;
  runner?: "builtin" | "pm2";
  nodePath: string;
  cliPath: string;
  restart: boolean;
  runningHint: string[];
  packages?: ApplyPackage[];
  npm?: ApplyNpmPlan;
};

/** 从全局 node_modules 目录推导 npm prefix，供 `npm install -g --prefix` 固定落点。 */
export function npmPrefixFromRoot(npmRoot: string): string {
  const parent = path.dirname(npmRoot);
  if (process.platform === "win32" || path.basename(parent).toLowerCase() === "npm") return parent;
  if (path.basename(parent) === "lib") return path.dirname(parent);
  return parent;
}

export type ApplyState =
  | "building"
  | "scheduled"
  | "waiting"
  | "stopping"
  | "swapping"
  | "installing"
  | "starting"
  | "success"
  | "failed";

export type ApplyStatus = {
  id: string;
  kind: ApplyKind;
  state: ApplyState;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  message: string;
  errors: string[];
  rolledBack?: boolean;
  details?: Record<string, unknown>;
};

type ApplyLock = {
  id: string;
  pid: number;
  kind: ApplyKind;
  createdAt: number;
};

const LOCK_FILE = "apply.lock";
const PLAN_FILE = "plan.json";
const STATUS_FILE = "status.json";
const LOG_FILE = "apply.log";
const RUNNER_CLAIM_FILE = "runner.lock";
const SCHEDULE_GRACE_MS = 2 * 60 * 1000;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function writeJsonAtomic(file: string, value: unknown, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // Windows 上目标存在时 rename 可能失败；先移走再换。
    try {
      fs.rmSync(file, { force: true });
      fs.renameSync(tmp, file);
    } catch (retryError) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw retryError ?? error;
    }
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type RunnerClaim = { id: string; pid: number; startedAt: number };

function runnerClaimPath(id: string, root: string): string {
  return path.join(applyDir(id, root), RUNNER_CLAIM_FILE);
}

type MigrateGuard = { fd: number; file: string };

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* 极端环境不支持时直接重试 */
  }
}

/** 短暂串行化「清理陈旧锁/认领文件 + 重建」，避免两个进程同时把对方刚建的新锁删掉。 */
function acquireMigrateGuard(file: string): MigrateGuard | null {
  const guard = `${file}.guard`;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(guard, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      return { fd, file: guard };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      let stale = false;
      try {
        const data = readJson<{ pid?: number; at?: number }>(guard);
        if (data && data.pid) {
          stale = !isPidAlive(data.pid) || Date.now() - (data.at ?? 0) > 10000;
        } else {
          const stat = fs.statSync(guard);
          stale = Date.now() - stat.mtimeMs > 10000;
        }
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          fs.rmSync(guard, { force: true });
        } catch {
          /* ignore */
        }
      }
      sleepSync(20);
    }
  }
  return null;
}

function releaseMigrateGuard(guard: MigrateGuard | null): void {
  if (!guard) return;
  try {
    fs.closeSync(guard.fd);
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(guard.file, { force: true });
  } catch {
    /* ignore */
  }
}

/** 原子占坑：同一计划 id 只允许一个编排进程（_apply）运行。 */
export function tryClaimRunner(
  id: string,
  root: string = WEMIND_ROOT,
  pid: number = process.pid,
): boolean {
  const file = runnerClaimPath(id, root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(
        fd,
        `${JSON.stringify({ id, pid, startedAt: Date.now() } satisfies RunnerClaim)}\n`,
        "utf8",
      );
      fs.closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
      const current = readJson<RunnerClaim>(file);
      if (current && isPidAlive(current.pid)) return false;
      const guard = acquireMigrateGuard(file);
      if (!guard) continue;
      try {
        const recheck = readJson<RunnerClaim>(file);
        if (recheck && isPidAlive(recheck.pid)) return false;
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
        try {
          const fd = fs.openSync(file, "wx", 0o600);
          fs.writeFileSync(
            fd,
            `${JSON.stringify({ id, pid, startedAt: Date.now() } satisfies RunnerClaim)}\n`,
            "utf8",
          );
          fs.closeSync(fd);
          return true;
        } catch {
          /* 另一个进程已创建，重试循环会检查 */
        }
      } finally {
        releaseMigrateGuard(guard);
      }
    }
  }
  return false;
}

export function releaseRunnerClaim(id: string, root: string = WEMIND_ROOT): void {
  const file = runnerClaimPath(id, root);
  const current = readJson<RunnerClaim>(file);
  if (current && current.pid !== process.pid) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* ignore */
  }
}

export function applyRoot(root: string = WEMIND_ROOT): string {
  return path.join(root, "apply");
}

export function applyDir(id: string, root: string = WEMIND_ROOT): string {
  if (!/^[a-z0-9][a-z0-9-]{2,80}$/i.test(id)) throw new Error(`非法的更新编号：${id}`);
  return path.join(applyRoot(root), id);
}

export function newApplyId(kind: ApplyKind): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  return `${kind}-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

export function applyLockPath(root: string = WEMIND_ROOT): string {
  return path.join(root, LOCK_FILE);
}

function readStatusFile(id: string, root: string): ApplyStatus | null {
  try {
    return readJson<ApplyStatus>(path.join(applyDir(id, root), STATUS_FILE));
  } catch {
    return null;
  }
}

export function readApplyLock(root: string = WEMIND_ROOT): ApplyLock | null {
  return readJson<ApplyLock>(applyLockPath(root));
}

function lockIsLive(lock: ApplyLock, root: string): boolean {
  const status = readStatusFile(lock.id, root);
  if (status?.finishedAt || status?.state === "success" || status?.state === "failed") return false;
  if (isPidAlive(lock.pid)) {
    if (!status) return Date.now() - lock.createdAt < SCHEDULE_GRACE_MS;
    // PID 可能被复用：持有锁超过 3 小时仍未完成视为异常陈旧锁（最长 delay 1h + 构建/安装）。
    return Date.now() - status.updatedAt < 3 * 60 * 60 * 1000;
  }
  // 发起/接管进程已退出：等待调度交接的短暂窗口仍视为持有锁。
  if (!status) return Date.now() - lock.createdAt < SCHEDULE_GRACE_MS;
  if (status.state === "scheduled" || status.state === "waiting" || status.state === "building") {
    return Date.now() - status.updatedAt < SCHEDULE_GRACE_MS;
  }
  // 已进入停服/换文件/装包阶段：即使进程死了也保持锁，等恢复流程处理完再释放。
  return true;
}

export function applyLockIsActive(root: string = WEMIND_ROOT): boolean {
  const lock = readApplyLock(root);
  return Boolean(lock && lockIsLive(lock, root));
}

/** 原子创建/接管 apply 锁（wx + 陈旧锁原子迁移，避免 TOCTOU 与 PID 复用永久锁）。 */
export function acquireApplyLock(kind: ApplyKind, id: string, root: string = WEMIND_ROOT): string {
  const file = applyLockPath(root);
  fs.mkdirSync(root, { recursive: true });
  const lock: ApplyLock = { id, pid: process.pid, kind, createdAt: Date.now() };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
      fs.closeSync(fd);
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const current = readApplyLock(root);
      if (current && lockIsLive(current, root)) {
        throw new Error(
          `另一个更新正在进行（${current.kind || "未知"}，pid ${current.pid || "?"}）。等它结束，或先看 wemind update-status。`,
        );
      }
      const guard = acquireMigrateGuard(file);
      if (!guard) continue;
      try {
        const recheck = readApplyLock(root);
        if (recheck && lockIsLive(recheck, root)) {
          throw new Error(
            `另一个更新正在进行（${recheck.kind || "未知"}，pid ${recheck.pid || "?"}）。等它结束，或先看 wemind update-status。`,
          );
        }
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
        try {
          const fd = fs.openSync(file, "wx", 0o600);
          fs.writeFileSync(fd, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
          fs.closeSync(fd);
          return file;
        } catch {
          /* 另一个进程已创建，重试循环会检查 */
        }
      } finally {
        releaseMigrateGuard(guard);
      }
    }
  }
  throw new Error("无法获取更新锁（多个更新同时启动），请稍后重试并查看 wemind update-status。");
}

/** 系统任务进程接管：只接受 plan id 与锁一致的接管，不抢占别人的锁。 */
export function adoptApplyLock(id: string, kind: ApplyKind, root: string = WEMIND_ROOT): void {
  const lock = readApplyLock(root);
  if (!lock || lock.id !== id) {
    throw new Error(
      `更新锁不属于本次计划（期望 ${id}，实际 ${lock?.id ?? "无"}），为避免并发改动已退出。`,
    );
  }
  writeJsonAtomic(
    applyLockPath(root),
    { ...lock, pid: process.pid, kind } satisfies ApplyLock,
    0o600,
  );
}

export function releaseApplyLock(id: string, root: string = WEMIND_ROOT): void {
  const lock = readApplyLock(root);
  if (lock && lock.id !== id) return; // 不释放别人的锁
  try {
    fs.rmSync(applyLockPath(root), { force: true });
  } catch {
    /* ignore */
  }
}

export function writeApplyPlan(plan: ApplyPlan, root: string = WEMIND_ROOT): string {
  const dir = applyDir(plan.id, root);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(dir, PLAN_FILE), plan);
  return dir;
}

export function readApplyPlan(id: string, root: string = WEMIND_ROOT): ApplyPlan | null {
  try {
    return readJson<ApplyPlan>(path.join(applyDir(id, root), PLAN_FILE));
  } catch {
    return null;
  }
}

export function statusPath(id: string, root: string = WEMIND_ROOT): string {
  return path.join(applyDir(id, root), STATUS_FILE);
}

export function writeApplyStatus(status: ApplyStatus, root: string = WEMIND_ROOT): void {
  writeJsonAtomic(statusPath(status.id, root), status);
}

export function readApplyStatus(id: string, root: string = WEMIND_ROOT): ApplyStatus | null {
  try {
    return readStatusFile(id, root);
  } catch {
    return null;
  }
}

export function appendApplyLog(id: string, line: string, root: string = WEMIND_ROOT): void {
  try {
    const file = path.join(applyDir(id, root), LOG_FILE);
    fs.appendFileSync(file, `[${new Date().toISOString()}] ${line}\n`, "utf8");
  } catch {
    /* 日志尽力而为，不影响主流程 */
  }
}

export function listApplyStatuses(root: string = WEMIND_ROOT): ApplyStatus[] {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(applyRoot(root));
  } catch {
    return [];
  }
  const statuses: ApplyStatus[] = [];
  for (const entry of entries) {
    if (!/^[a-z0-9][a-z0-9-]{2,80}$/i.test(entry)) continue;
    const status = readStatusFile(entry, root);
    if (status) statuses.push(status);
  }
  return statuses.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function latestApplyStatus(root: string = WEMIND_ROOT): ApplyStatus | null {
  return listApplyStatuses(root)[0] ?? null;
}

/** 清理 7 天前的旧更新记录（保留当前锁对应的计划）。 */
export function pruneApplyDirs(root: string = WEMIND_ROOT, keepId?: string): void {
  const base = applyRoot(root);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(base);
  } catch {
    return;
  }
  const now = Date.now();
  const dirs: Array<{ name: string; mtime: number }> = [];
  for (const name of entries) {
    if (!/^[a-z0-9][a-z0-9-]{2,80}$/i.test(name)) continue;
    if (name === keepId) continue;
    const full = path.join(base, name);
    try {
      const st = fs.statSync(full);
      if (!st.isDirectory()) continue;
      dirs.push({ name, mtime: st.mtimeMs });
    } catch {
      /* ignore */
    }
  }
  dirs.sort((a, b) => b.mtime - a.mtime);
  for (let i = 0; i < dirs.length; i += 1) {
    const d = dirs[i];
    if (i >= 20 || now - d.mtime > KEEP_MS) {
      try {
        fs.rmSync(path.join(base, d.name), { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

const STATE_LABELS: Record<ApplyState, string> = {
  building: "正在构建（未停止服务）",
  scheduled: "已排期",
  waiting: "等待执行",
  stopping: "正在停止服务",
  swapping: "正在替换文件",
  installing: "正在安装 CLI",
  starting: "正在重启并校验服务",
  success: "成功",
  failed: "失败",
};

export function formatApplyStatus(root: string = WEMIND_ROOT): string {
  const lock = readApplyLock(root);
  const active = applyLockIsActive(root);
  const latest = latestApplyStatus(root);
  if (!latest && !lock) return "还没有更新记录。";
  const target =
    latest && (!lock || lock.id === latest.id)
      ? latest
      : lock
        ? readApplyStatus(lock.id, root)
        : latest;
  if (!target) return "还没有更新记录。";
  const kind = target.kind === "rebuild" ? "源码重建" : "npm 升级";
  const lines = [
    `最近一次更新：${kind}（${target.id}）`,
    `状态：${STATE_LABELS[target.state]}${active ? "（锁持有中，进程仍在执行或等待）" : ""}`,
    `开始：${new Date(target.createdAt).toLocaleString()}`,
    `更新：${new Date(target.updatedAt).toLocaleString()}`,
    `说明：${target.message}`,
  ];
  if (target.rolledBack) lines.push("回滚：已回滚");
  for (const error of target.errors.slice(-5)) lines.push(`错误：${error}`);
  lines.push(`日志：${path.join(applyDir(target.id, root), LOG_FILE)}`);
  return lines.join("\n");
}
