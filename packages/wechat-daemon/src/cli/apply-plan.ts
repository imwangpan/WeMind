import fs from "node:fs";
import path from "node:path";
import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";
import { CLI_PID_MARKERS, commandLines, identifyProcess } from "../shared/process/proc-identity.js";
import type { ApplyTaskIdentity } from "./apply-tasks.js";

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
  /** 发起更新的执行者任务：到点检查未完成任务时跳过它，避免把自己当阻塞项。 */
  excludeTask?: ApplyTaskIdentity;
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
  /** 回滚不完整或无法确认时保留更新锁，阻止下一次更新覆盖现场。 */
  recoveryRequired?: boolean;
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
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : "utf8");
  try {
    fs.renameSync(tmp, file);
    try {
      fs.rmSync(`${file}.bak`, { force: true });
    } catch {
      /* ignore */
    }
  } catch (error) {
    // Windows 上目标存在时 rename 可能失败：先把原文件移到固定备份（读取端会回退读取它），
    // 换入成功后才删备份；失败则恢复原文件。崩溃在中间时仍能读到旧的有效内容。
    const backup = `${file}.bak`;
    let movedOriginal = false;
    try {
      try {
        fs.rmSync(backup, { force: true });
      } catch {
        /* ignore */
      }
      if (fs.existsSync(file)) {
        fs.renameSync(file, backup);
        movedOriginal = true;
      }
      fs.renameSync(tmp, file);
      if (movedOriginal) fs.rmSync(backup, { force: true });
    } catch (retryError) {
      if (movedOriginal && !fs.existsSync(file)) {
        try {
          fs.renameSync(backup, file);
        } catch {
          /* 保留备份文件，不能丢原内容 */
        }
      }
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw retryError ?? error;
    }
  }
}

/** 原子创建内容完整的目标文件：先写临时文件，再 hardlink 到目标；不存在的目标同一时刻只会成功一个。 */
function createExclusiveJson(file: string, value: unknown, mode: number = 0o600): boolean {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
    try {
      fs.linkSync(tmp, file);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      // 少数文件系统不支持硬链接：退回独占复制（保留 COPYFILE_EXCL 的不覆盖语义）。
      try {
        fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL);
        try {
          fs.chmodSync(file, mode);
        } catch {
          /* Windows 上 chmod 无效，尽力而为 */
        }
        return true;
      } catch (copyError) {
        if ((copyError as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw copyError;
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function readJsonFromFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function readJson<T>(file: string): T | null {
  const main = readJsonFromFile<T>(file);
  if (main !== null) return main;
  // 写入回退时原文件暂存到 .bak；主文件缺失/损坏时回退读取旧内容，避免误判为空锁/无状态。
  return fs.existsSync(file) ? null : readJsonFromFile<T>(`${file}.bak`);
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
    let opened: number | null = null;
    try {
      opened = fs.openSync(guard, "wx", 0o600);
      fs.writeFileSync(opened, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      return { fd: opened, file: guard };
    } catch (error) {
      if (opened !== null) {
        try {
          fs.closeSync(opened);
        } catch {
          /* ignore */
        }
        try {
          fs.rmSync(guard, { force: true });
        } catch {
          /* ignore */
        }
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      let stale = false;
      try {
        const data = readJson<{ pid?: number; at?: number }>(guard);
        if (data && data.pid) {
          // 持有 guard 的进程还活着就不能按时间抢：它可能只是被系统暂停；PID 被复用（other）才算陈旧。
          const owner = lockOwnerState(data.pid);
          stale = owner === "dead" || owner === "other";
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

export type LockOwnerState = "live" | "dead" | "other" | "unknown";

/** 锁持有者状态；活着但命令行已不是 WeMind CLI 视为 PID 复用。查询不到命令行时保守为 unknown。 */
export function lockOwnerState(pid: number): LockOwnerState {
  if (!isPidAlive(pid)) return "dead";
  if (pid === process.pid) return "live";
  const identity = identifyProcess(pid, CLI_PID_MARKERS, commandLines([pid]));
  if (identity === "ours") return "live";
  if (identity === "unknown") return "unknown";
  return "other";
}

function runnerClaimIsLive(claim: RunnerClaim): boolean {
  const state = lockOwnerState(claim.pid);
  return state === "live" || state === "unknown";
}

function createRunnerClaim(file: string, id: string, pid: number): boolean {
  const claim: RunnerClaim = { id, pid, startedAt: Date.now() };
  return createExclusiveJson(file, claim, 0o600);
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
    if (createRunnerClaim(file, id, pid)) {
      try {
        fs.rmSync(`${file}.bak`, { force: true });
      } catch {
        /* ignore */
      }
      return true;
    }
    const current = readJson<RunnerClaim>(file);
    if (!current) return false; // 空文件/损坏：保留现场，不抢锁
    if (runnerClaimIsLive(current)) return false;
    const guard = acquireMigrateGuard(file);
    if (!guard) continue;
    try {
      const recheck = readJson<RunnerClaim>(file);
      if (!recheck) {
        if (fs.existsSync(file)) return false;
      } else if (runnerClaimIsLive(recheck)) {
        return false;
      } else {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
      }
      if (createRunnerClaim(file, id, pid)) return true;
    } finally {
      releaseMigrateGuard(guard);
    }
  }
  return false;
}

export function releaseRunnerClaim(id: string, root: string = WEMIND_ROOT): void {
  const file = runnerClaimPath(id, root);
  const current = readJson<RunnerClaim>(file);
  // 读不到（缺失或损坏）或不是自己：不删除，避免误删别人的认领。
  if (!current || current.pid !== process.pid) return;
  try {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.bak`, { force: true });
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

const APPLY_STATES = new Set<ApplyStatus["state"]>([
  "building",
  "scheduled",
  "waiting",
  "stopping",
  "swapping",
  "installing",
  "starting",
  "success",
  "failed",
]);

function readStatusFile(id: string, root: string): ApplyStatus | null {
  try {
    const value = readJson<Partial<ApplyStatus>>(path.join(applyDir(id, root), STATUS_FILE));
    if (!value || typeof value !== "object") return null;
    if (value.id !== id) return null;
    if (value.kind !== "rebuild" && value.kind !== "upgrade") return null;
    if (typeof value.state !== "string" || !APPLY_STATES.has(value.state as ApplyStatus["state"]))
      return null;
    if (typeof value.message !== "string" || !Array.isArray(value.errors)) return null;
    return value as ApplyStatus;
  } catch {
    return null;
  }
}

export function readApplyLock(root: string = WEMIND_ROOT): ApplyLock | null {
  const value = readJson<Partial<ApplyLock>>(applyLockPath(root));
  if (!value || typeof value !== "object") return null;
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9-]{2,80}$/i.test(value.id)) return null;
  if (!Number.isInteger(value.pid) || (value.pid as number) <= 0) return null;
  if (value.kind !== "rebuild" && value.kind !== "upgrade") return null;
  if (typeof value.createdAt !== "number") return null;
  return value as ApplyLock;
}

function statusFileIsPresent(id: string, root: string): boolean {
  try {
    return fs.existsSync(statusPath(id, root));
  } catch {
    return false;
  }
}

function lockIsLive(lock: ApplyLock, root: string): boolean {
  const statusPresent = statusFileIsPresent(lock.id, root);
  const status = readStatusFile(lock.id, root);
  // 状态文件存在却读不出来：保守视为活跃锁，交给人工/恢复流程，不自动接管覆盖现场。
  if (statusPresent && !status) return true;
  if (status?.recoveryRequired || status?.rolledBack === false) return true;
  // 先看锁持有进程是否仍活着：终态写入后到 finally 释放锁之间，持有者仍可能在清理备份。
  const owner = lockOwnerState(lock.pid);
  if (owner === "live" || owner === "unknown") return true;
  if (status?.finishedAt || status?.state === "success" || status?.state === "failed") return false;
  if (!status) return Date.now() - lock.createdAt < SCHEDULE_GRACE_MS;
  if (status.state === "scheduled" || status.state === "waiting" || status.state === "building") {
    // 发起/接管进程已退出：等待调度交接的短暂窗口仍视为持有锁。
    return Date.now() - status.updatedAt < SCHEDULE_GRACE_MS;
  }
  // 已进入停服/换文件/装包/重启阶段：无论旧 pid 已死还是被复用，都保持锁到恢复流程处理完。
  return true;
}

export function applyLockIsActive(root: string = WEMIND_ROOT): boolean {
  const file = applyLockPath(root);
  if (!fs.existsSync(file)) return false;
  const lock = readApplyLock(root);
  // 锁文件存在却读不出来：保守视为活跃，避免覆盖现场；update-status 会提示损坏。
  if (!lock) return true;
  return lockIsLive(lock, root);
}

/** 原子创建/接管 apply 锁（不覆盖、不删除损坏锁，避免 TOCTOU 与 PID 复用永久锁）。 */
export function acquireApplyLock(kind: ApplyKind, id: string, root: string = WEMIND_ROOT): string {
  const file = applyLockPath(root);
  fs.mkdirSync(root, { recursive: true });
  const lock: ApplyLock = { id, pid: process.pid, kind, createdAt: Date.now() };
  const create = () => createExclusiveJson(file, lock, 0o600);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (create()) return file;
    const current = readApplyLock(root);
    if (!current) {
      throw new Error(
        `更新锁文件损坏或为空（${file}），无法安全判断是否另有更新；请检查 wemind update-status 与锁文件后重试。`,
      );
    }
    if (lockIsLive(current, root)) {
      throw new Error(
        `另一个更新正在进行（${current.kind || "未知"}，pid ${current.pid || "?"}）。等它结束，或先看 wemind update-status。`,
      );
    }
    const guard = acquireMigrateGuard(file);
    if (!guard) continue;
    try {
      const recheck = readApplyLock(root);
      if (!recheck) {
        if (fs.existsSync(file)) {
          throw new Error(
            `更新锁文件损坏或为空（${file}），已保留现场；请检查 wemind update-status。`,
          );
        }
      } else if (lockIsLive(recheck, root)) {
        throw new Error(
          `另一个更新正在进行（${recheck.kind || "未知"}，pid ${recheck.pid || "?"}）。等它结束，或先看 wemind update-status。`,
        );
      } else {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
      }
      if (create()) return file;
    } finally {
      releaseMigrateGuard(guard);
    }
  }
  throw new Error("无法获取更新锁（多个更新同时启动），请稍后重试并查看 wemind update-status。");
}

/** 系统任务进程接管：只接受 plan id 与锁一致的接管，不抢占别人的锁。 */
export function adoptApplyLock(id: string, kind: ApplyKind, root: string = WEMIND_ROOT): void {
  const file = applyLockPath(root);
  const guard = acquireMigrateGuard(file);
  if (!guard) throw new Error("更新锁正在被其他进程调整，请稍后重试并查看 wemind update-status。");
  try {
    const lock = readApplyLock(root);
    if (!lock || lock.id !== id) {
      throw new Error(
        `更新锁不属于本次计划（期望 ${id}，实际 ${lock?.id ?? "无"}），为避免并发改动已退出。`,
      );
    }
    writeJsonAtomic(file, { ...lock, pid: process.pid, kind } satisfies ApplyLock, 0o600);
  } finally {
    releaseMigrateGuard(guard);
  }
}

export function releaseApplyLock(id: string, root: string = WEMIND_ROOT): void {
  const lock = readApplyLock(root);
  if (!lock || lock.id !== id) return; // 读不到/损坏或不是自己的锁：不删
  try {
    fs.rmSync(applyLockPath(root), { force: true });
    fs.rmSync(`${applyLockPath(root)}.bak`, { force: true });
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
  const lockFilePresent = fs.existsSync(applyLockPath(root));
  const lock = readApplyLock(root);
  const active = applyLockIsActive(root);
  const latest = latestApplyStatus(root);
  if (!latest && !lock && !lockFilePresent) return "还没有更新记录。";
  if (!lock && lockFilePresent && !latest) {
    return [
      `更新锁文件损坏或为空：${applyLockPath(root)}`,
      "已保守阻止下一次更新；请检查锁文件内容后手动处理。",
    ].join("\n");
  }
  const target =
    latest && (!lock || lock.id === latest.id)
      ? latest
      : lock
        ? readApplyStatus(lock.id, root)
        : latest;
  if (!target) {
    if (lock) {
      const detail = statusFileIsPresent(lock.id, root)
        ? "锁对应的状态文件损坏，无法确认更新进度"
        : "还没有状态记录，可能仍在调度启动或计划文件缺失";
      return [
        `保留着更新锁：${lock.kind === "rebuild" ? "源码重建" : "npm 升级"}（${lock.id}，pid ${lock.pid}）`,
        `状态：${detail}；已保守保留锁，请检查日志：${path.join(applyDir(lock.id, root), LOG_FILE)}`,
      ].join("\n");
    }
    return "还没有更新记录。";
  }
  const kind = target.kind === "rebuild" ? "源码重建" : "npm 升级";
  const needsRecovery = target.recoveryRequired === true || target.rolledBack === false;
  const lockNote = active
    ? needsRecovery
      ? "（更新锁保留：需要人工检查恢复）"
      : "（锁持有中，进程仍在执行或等待）"
    : "";
  const lines = [
    `最近一次更新：${kind}（${target.id}）`,
    `状态：${STATE_LABELS[target.state]}${lockNote}`,
    `开始：${new Date(target.createdAt).toLocaleString()}`,
    `更新：${new Date(target.updatedAt).toLocaleString()}`,
    `说明：${target.message}`,
  ];
  if (!lock && lockFilePresent) {
    lines.push(`锁定：更新锁文件损坏或为空（${applyLockPath(root)}），已保守阻止下一次更新`);
  }
  if (target.rolledBack) lines.push("回滚：已回滚/未改动，受影响服务已恢复");
  if (needsRecovery) lines.push("恢复：自动回滚/恢复未完成，现场已保留，请先人工检查再继续更新");
  for (const error of target.errors.slice(-5)) lines.push(`错误：${error}`);
  lines.push(`日志：${path.join(applyDir(target.id, root), LOG_FILE)}`);
  return lines.join("\n");
}
