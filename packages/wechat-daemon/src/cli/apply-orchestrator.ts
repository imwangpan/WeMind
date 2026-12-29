import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { accountDir, listAccounts, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { writeApplyNotice } from "../shared/apply-notice.js";
import { stableExecPath } from "../shared/launcher-env.js";
import {
  CLI_PID_MARKERS,
  commandLines,
  identifyProcess,
  isAlive,
} from "../shared/process/proc-identity.js";
import { bridgePidOf } from "../ipc/control-bridge.js";
import { readPid } from "./cli-context.js";
import { existingDaemon, startDaemon, stopDaemon } from "./process-lifecycle.js";
import { controlHubStatus, ensureControlHub, stopControlHub } from "../control-mcp/hub/manager.js";
import { activeTaskBlockMessage, checkActiveApplyTasks } from "./apply-tasks.js";
import {
  adoptApplyLock,
  appendApplyLog,
  applyDir,
  applyLockIsActive,
  applyLockPath,
  lockOwnerState,
  npmPrefixFromRoot,
  readApplyPlan,
  readApplyStatus,
  readApplyLock,
  releaseApplyLock,
  releaseRunnerClaim,
  tryClaimRunner,
  writeApplyStatus,
  type ApplyPackage,
  type ApplyPlan,
  type ApplyStatus,
} from "./apply-plan.js";

type StopKeysResult = {
  ok: boolean;
  stopped: string[];
  failedKey?: string;
  msg: string;
};

type StartResult = {
  ok: boolean;
  started: string[];
  attempted: string[];
  failedKey?: string;
  errors: string[];
};

type NpmResult = { ok: boolean; out: string };

class ApplyCancelledError extends Error {
  constructor() {
    super("收到中断信号，更新已取消");
    this.name = "ApplyCancelledError";
  }
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ApplyCancelledError();
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApplyCancelledError());
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new ApplyCancelledError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

type BackupMarker = { id: string; package: string; createdAt: number };

function backupMarkerPath(pkg: ApplyPackage): string {
  return `${pkg.backupDir}.apply.json`;
}

function readBackupMarker(pkg: ApplyPackage): BackupMarker | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(backupMarkerPath(pkg), "utf8"),
    ) as Partial<BackupMarker>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return null;
    return {
      id: parsed.id,
      package: String(parsed.package ?? pkg.name),
      createdAt: Number(parsed.createdAt ?? 0),
    };
  } catch {
    return null;
  }
}

function removeBackupMarker(pkg: ApplyPackage): void {
  try {
    fs.rmSync(backupMarkerPath(pkg), { force: true });
  } catch {
    /* ignore */
  }
}

export function swapRebuildPackages(packages: ApplyPackage[], ownerId?: string): void {
  // 准备：先全量校验所有新产物与备份现状；任何一步失败都不动 dist / backup。
  for (const pkg of packages) {
    if (!fs.existsSync(pkg.stagedDir)) throw new Error(`新构建目录不存在：${pkg.stagedDir}`);
    if (
      !fs.existsSync(path.join(pkg.stagedDir, pkg.name === "wechat-daemon" ? "cli.js" : "index.js"))
    )
      throw new Error(`新构建缺少入口文件：${pkg.stagedDir}`);
    if (fs.existsSync(pkg.backupDir) && !fs.existsSync(pkg.distDir)) {
      throw new Error(`存在未恢复的旧构建备份且当前 dist 不存在，拒绝覆盖：${pkg.backupDir}`);
    }
  }
  // 校验全部通过后，清理上次成功替换遗留的旧备份（dist 仍在，没有风险）。
  for (const pkg of packages) {
    if (fs.existsSync(pkg.backupDir) && fs.existsSync(pkg.distDir)) {
      fs.rmSync(pkg.backupDir, { recursive: true, force: true });
      removeBackupMarker(pkg);
    }
  }

  try {
    for (const pkg of packages) {
      const hadDist = pkg.hadDist && fs.existsSync(pkg.distDir);
      try {
        // 先写归属标记再挪 dist：中途崩溃时备份仍有本轮标记可确认归属。
        if (hadDist) {
          fs.writeFileSync(
            backupMarkerPath(pkg),
            `${JSON.stringify({ id: ownerId ?? "", package: pkg.name, createdAt: Date.now() })}\n`,
            { encoding: "utf8", mode: 0o600 },
          );
          fs.renameSync(pkg.distDir, pkg.backupDir);
        }
        fs.renameSync(pkg.stagedDir, pkg.distDir);
      } catch (error) {
        // 当前包只挪了旧 dist，先放回去再交给外层回滚已完成的包。
        try {
          if (hadDist && fs.existsSync(pkg.backupDir) && !fs.existsSync(pkg.distDir))
            fs.renameSync(pkg.backupDir, pkg.distDir);
        } catch {
          /* 保留备份与标记，由外层恢复并报告 */
        }
        if (!fs.existsSync(pkg.backupDir) || !hadDist) removeBackupMarker(pkg);
        throw error;
      }
    }
  } catch (error) {
    const rollbackErrors = restoreRebuildPackages(packages, ownerId);
    const suffix = rollbackErrors.length
      ? `；已替换内容回滚不完整：${rollbackErrors.join(" | ")}`
      : "";
    const wrapped = new Error(`${(error as Error).message}${suffix}`);
    (wrapped as Error & { rollbackErrors?: string[] }).rollbackErrors = rollbackErrors;
    throw wrapped;
  }
}

/**
 * 依据备份目录是否存在做幂等回滚：
 * - backup 存在：该包旧 dist 已挪走，删除当前（可能是新）dist 并放回 backup；
 * - backup 不存在：该包尚未替换（保持旧 dist），或本来没有 dist、新 dist 已换上（删除新 dist 恢复无）。
 * 传入 ownerId 时，只回滚备份标记属于本轮更新的备份；无法确认归属的备份保留并报告。
 */
export function restoreRebuildPackages(packages: ApplyPackage[], ownerId?: string): string[] {
  const errors: string[] = [];
  for (const pkg of [...packages].reverse()) {
    try {
      if (fs.existsSync(pkg.backupDir)) {
        const marker = readBackupMarker(pkg);
        if (ownerId && marker?.id !== ownerId) {
          errors.push(`${pkg.name} 备份归属无法确认（标记 ${marker?.id ?? "缺失"}），未覆盖`);
          continue;
        }
        if (fs.existsSync(pkg.distDir)) fs.rmSync(pkg.distDir, { recursive: true, force: true });
        fs.renameSync(pkg.backupDir, pkg.distDir);
        removeBackupMarker(pkg);
        continue;
      }
      if (!pkg.hadDist && fs.existsSync(pkg.distDir) && !fs.existsSync(pkg.stagedDir)) {
        fs.rmSync(pkg.distDir, { recursive: true, force: true });
        removeBackupMarker(pkg);
      }
    } catch (error) {
      errors.push(`${pkg.name} 回滚失败：${(error as Error).message}`);
    }
  }
  return errors;
}

function removeRebuildBackups(packages: ApplyPackage[], ownerId: string): string[] {
  const errors: string[] = [];
  for (const pkg of packages) {
    try {
      if (!fs.existsSync(pkg.backupDir)) {
        removeBackupMarker(pkg);
        continue;
      }
      const marker = readBackupMarker(pkg);
      if (marker?.id !== ownerId) {
        errors.push(`${pkg.name} 备份归属无法确认（标记 ${marker?.id ?? "缺失"}），未清理`);
        continue;
      }
      if (!fs.existsSync(pkg.distDir)) {
        errors.push(`${pkg.name} 当前 dist 不存在，保留旧备份不清理`);
        continue;
      }
      fs.rmSync(pkg.backupDir, { recursive: true, force: true });
      removeBackupMarker(pkg);
    } catch (error) {
      errors.push(`${pkg.name} 清理旧备份失败：${(error as Error).message}`);
    }
  }
  return errors;
}

function uniqueKeys(keys: Array<string | undefined>): string[] {
  return [...new Set(keys.filter((key): key is string => Boolean(key)))];
}

function runningKeys(): string[] {
  return listAccounts()
    .map((account) => account.key)
    .filter((key) => {
      try {
        return existingDaemon(key) !== null;
      } catch {
        return false;
      }
    });
}

function hubIsRunning(root: string): boolean {
  try {
    return controlHubStatus(root).running;
  } catch {
    return false;
  }
}

function stopHubForApply(root: string, id: string): { ok: boolean; msg: string } {
  const result = stopControlHub(root);
  appendApplyLog(
    id,
    result.ok ? `已停止控制 MCP hub：${result.msg}` : `停止控制 MCP hub 失败：${result.msg}`,
    root,
  );
  return result;
}

function ensureHubAfterApply(cliPath: string, id: string, root: string): string | undefined {
  const result = ensureControlHub({ cliPath, root });
  if (result.ok) {
    appendApplyLog(id, `控制 MCP hub：${result.msg}`, root);
    return undefined;
  }
  appendApplyLog(id, `控制 MCP hub 启动失败：${result.msg}`, root);
  return `控制 MCP hub 启动失败：${result.msg}`;
}

function stopKeys(
  keys: string[],
  id: string,
  root: string,
  onStopped?: (stopped: string[]) => void,
): StopKeysResult {
  const stopped: string[] = [];
  for (const key of keys) {
    let result: { ok: boolean; msg: string };
    try {
      result = stopDaemon(key);
    } catch (error) {
      result = { ok: false, msg: (error as Error).message };
    }
    if (!result.ok) {
      appendApplyLog(id, `停止账号 ${key} 失败：${result.msg}`, root);
      return { ok: false, stopped, failedKey: key, msg: result.msg };
    }
    stopped.push(key);
    appendApplyLog(id, `已停止账号 ${key}：${result.msg}`, root);
    onStopped?.([...stopped]);
  }
  return {
    ok: true,
    stopped,
    msg: stopped.length ? `已停止 ${stopped.join(", ")}` : "没有运行中的账号",
  };
}

function notifyKeys(keys: string[], text: string, id: string, root: string): void {
  for (const key of uniqueKeys(keys)) {
    try {
      writeApplyNotice(accountDir(key), text, id);
    } catch (error) {
      appendApplyLog(id, `写通知失败（账号 ${key}）：${(error as Error).message}`, root);
    }
  }
}

function readUiRuntime(dir: string): { pid?: number; port?: number } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "ui.json"), "utf8")) as {
      pid?: number;
      port?: number;
    };
  } catch {
    return null;
  }
}

function uiDisabled(): boolean {
  const raw = (process.env.WEMIND_UI ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

/**
 * 就绪校验：daemon 活着、命令行身份是本项目、控制桥写入的 pid 对上、
 * UI health（若启用）返回同一个 pid 和期望版本，且连续稳定一小段时间。
 */
export async function waitDaemonReady(
  key: string,
  opts: {
    timeoutMs?: number;
    stableMs?: number;
    expectedVersion?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{ ok: boolean; reason?: string; pid?: number }> {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const stableMs = opts.stableMs ?? 2000;
  const dir = accountDir(key);
  const deadline = Date.now() + timeoutMs;
  let healthySince: number | null = null;
  let lastReason = "daemon 未启动";
  while (Date.now() < deadline) {
    assertNotCancelled(opts.signal);
    const pid = readPid(dir, "daemon.pid");
    if (!pid) {
      lastReason = "daemon.pid 尚未写入";
      healthySince = null;
      await sleep(300, opts.signal);
      continue;
    }
    if (!isAlive(pid)) {
      lastReason = `进程 ${pid} 已退出`;
      return { ok: false, reason: lastReason, pid };
    }
    const identity = identifyProcess(pid, CLI_PID_MARKERS, commandLines([pid]));
    if (identity !== "ours") {
      lastReason =
        identity === "other"
          ? `进程 ${pid} 被其他程序复用，不是 WeMind daemon`
          : `无法确认进程 ${pid} 的 WeMind 身份`;
      return { ok: false, reason: lastReason, pid };
    }
    if (bridgePidOf(dir) !== pid) {
      lastReason = "控制桥尚未就绪";
      healthySince = null;
      await sleep(300, opts.signal);
      continue;
    }
    if (!uiDisabled()) {
      const runtime = readUiRuntime(dir);
      if (!runtime || runtime.pid !== pid || !runtime.port) {
        lastReason = "UI 服务尚未就绪";
        healthySince = null;
        await sleep(300, opts.signal);
        continue;
      }
      let healthOk = false;
      try {
        const res = await fetch(`http://127.0.0.1:${runtime.port}/api/v1/health`, {
          signal: AbortSignal.timeout(1500),
        });
        const body = (await res.json()) as {
          ok?: boolean;
          data?: { ok?: boolean; pid?: number; version?: string };
        };
        healthOk =
          res.ok &&
          body.ok === true &&
          body.data?.ok === true &&
          body.data.pid === pid &&
          (!opts.expectedVersion || body.data.version === opts.expectedVersion);
        if (!healthOk)
          lastReason =
            opts.expectedVersion && body.data?.version !== opts.expectedVersion
              ? `health 版本 ${body.data?.version ?? "未知"} 与期望 ${opts.expectedVersion} 不一致`
              : `health 返回异常（HTTP ${res.status}）`;
      } catch (error) {
        if ((error as Error).name === "AbortError" && opts.signal?.aborted)
          throw new ApplyCancelledError();
        lastReason = `health 请求失败：${(error as Error).message}`;
      }
      if (!healthOk) {
        healthySince = null;
        await sleep(300, opts.signal);
        continue;
      }
    }
    if (healthySince === null) healthySince = Date.now();
    if (Date.now() - healthySince >= stableMs) {
      if (!isAlive(pid) || bridgePidOf(dir) !== pid) {
        return { ok: false, reason: `校验期间进程 ${pid} 退出或控制桥丢失`, pid };
      }
      const finalIdentity = identifyProcess(pid, CLI_PID_MARKERS, commandLines([pid]));
      if (finalIdentity !== "ours") {
        return {
          ok: false,
          reason:
            finalIdentity === "other"
              ? `进程 ${pid} 被其他程序复用，不是 WeMind daemon`
              : `无法确认进程 ${pid} 的 WeMind 身份`,
          pid,
        };
      }
      return { ok: true, pid };
    }
    await sleep(300, opts.signal);
  }
  return { ok: false, reason: `${lastReason}（等待 ${Math.round(timeoutMs / 1000)} 秒超时）` };
}

async function startAndVerify(
  keys: string[],
  runner: string | undefined,
  id: string,
  root: string,
  expectedVersion?: string,
  onAttempted?: (attempted: string[]) => void,
  signal?: AbortSignal,
): Promise<StartResult> {
  const started: string[] = [];
  const attempted: string[] = [];
  const errors: string[] = [];
  for (const key of keys) {
    assertNotCancelled(signal);
    let result: { ok: boolean; msg: string; already?: boolean };
    try {
      result = startDaemon(key, runner);
    } catch (error) {
      result = { ok: false, msg: (error as Error).message };
    }
    attempted.push(key);
    onAttempted?.([...attempted]);
    if (!result.ok || result.already) {
      const msg = result.already
        ? `账号 ${key} 启动时发现已有进程（未确认是本次新进程）`
        : `账号 ${key} 启动失败：${result.msg}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      return { ok: false, started, attempted, failedKey: key, errors };
    }
    const ready = await waitDaemonReady(key, { expectedVersion, signal });
    if (!ready.ok) {
      const msg = `账号 ${key} 启动后校验失败：${ready.reason}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      return { ok: false, started, attempted, failedKey: key, errors };
    }
    started.push(key);
    appendApplyLog(id, `账号 ${key} 已启动并通过就绪校验（pid ${ready.pid}）`, root);
  }
  return { ok: true, started, attempted, errors };
}

function isDaemonRunning(key: string): boolean {
  try {
    return existingDaemon(key) !== null;
  } catch {
    return true; // 读状态异常时保守尝试停止
  }
}

function stopStarted(keys: string[], id: string, root: string): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const key of uniqueKeys(keys)) {
    if (!isDaemonRunning(key)) continue;
    let result: { ok: boolean; msg: string };
    try {
      result = stopDaemon(key);
    } catch (error) {
      result = { ok: false, msg: (error as Error).message };
    }
    if (!result.ok) {
      const msg = `停止账号 ${key} 失败：${result.msg}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
    } else {
      appendApplyLog(id, `已停止账号 ${key}：${result.msg}`, root);
    }
  }
  return { ok: errors.length === 0, errors };
}

async function restartOld(
  keys: string[],
  runner: string | undefined,
  id: string,
  root: string,
): Promise<{ healthy: string[]; errors: string[] }> {
  const healthy: string[] = [];
  const errors: string[] = [];
  for (const key of uniqueKeys(keys)) {
    let result: { ok: boolean; msg: string; already?: boolean };
    try {
      result = startDaemon(key, runner);
    } catch (error) {
      result = { ok: false, msg: (error as Error).message };
    }
    if (result.ok && result.already) {
      const readyAlready = await waitDaemonReady(key, { timeoutMs: 10000 });
      if (readyAlready.ok) {
        healthy.push(key);
        appendApplyLog(id, `账号 ${key} 已有运行进程且校验通过，视为恢复`, root);
      } else {
        const msg = `恢复账号 ${key} 失败：已有进程但校验未通过（${readyAlready.reason}）`;
        errors.push(msg);
        appendApplyLog(id, msg, root);
      }
      continue;
    }
    if (!result.ok) {
      const msg = `恢复账号 ${key} 失败：${result.msg}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      continue;
    }
    const ready = await waitDaemonReady(key);
    if (!ready.ok) {
      const msg = `恢复账号 ${key} 后校验失败：${ready.reason}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      continue;
    }
    healthy.push(key);
    appendApplyLog(id, `账号 ${key} 已恢复并通过校验（pid ${ready.pid}）`, root);
  }
  return { healthy, errors };
}

function hasStagedPackages(plan: ApplyPlan): string | null {
  if (!plan.packages?.length) return "计划中没有待替换的构建产物";
  for (const pkg of plan.packages) {
    const entry = pkg.name === "wechat-daemon" ? "cli.js" : "index.js";
    if (!fs.existsSync(pkg.stagedDir)) return `新构建目录不存在：${pkg.stagedDir}`;
    if (!fs.existsSync(path.join(pkg.stagedDir, entry)))
      return `新构建缺少入口文件：${path.join(pkg.stagedDir, entry)}`;
  }
  return null;
}

function npmInvocation(args: string[]): { bin: string; argv: string[]; shell: boolean } {
  // 计划任务/瞬时单元里的 PATH 可能和交互 shell 不同：优先用和当前 node 同目录的 npm-cli.js，
  // 直接由 node 执行（不经过 cmd/sh），避免 npm.cmd 找不到或路径带空格被 shell 拆坏。
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const npmCli = candidates.find((file) => fs.existsSync(file));
  if (npmCli) {
    return { bin: process.execPath, argv: [npmCli, ...args], shell: false };
  }
  return {
    bin: process.platform === "win32" ? "npm.cmd" : "npm",
    argv: args,
    shell: process.platform === "win32",
  };
}

function runNpm(args: string[], id: string, root: string, prefix?: string): NpmResult {
  const fullArgs = prefix ? [...args.slice(0, 2), "--prefix", prefix, ...args.slice(2)] : args;
  const invocation = npmInvocation(fullArgs);
  appendApplyLog(id, `执行：${invocation.bin} ${invocation.argv.join(" ")}`, root);
  // npm install -g <pkg> 的 argv 形如 ["install","-g","pkg"]；--prefix 放在 -g 后、包名前。
  try {
    const stdout = execFileSync(invocation.bin, invocation.argv, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: invocation.shell,
      timeout: 5 * 60 * 1000,
      encoding: "utf8",
      env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
    });
    const out = String(stdout).trim();
    if (out) appendApplyLog(id, out.slice(-4000), root);
    return { ok: true, out };
  } catch (error) {
    const e = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const out =
      `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim() || e.message || String(error);
    appendApplyLog(id, `命令失败：${out.slice(-4000)}`, root);
    return { ok: false, out };
  }
}

function installedCliVersion(root: string): string | null {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, "@wemind", "cli", "package.json"), "utf8"),
    ) as { version?: string };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

function verifyCli(cliPath: string, root: string, expectedVersion?: string): NpmResult {
  const installed = installedCliVersion(root);
  if (!installed) return { ok: false, out: "无法读取已安装的 @wemind/cli/package.json" };
  if (expectedVersion && installed !== expectedVersion)
    return { ok: false, out: `已安装版本 ${installed} 与期望 ${expectedVersion} 不一致` };
  try {
    const out = execFileSync(stableExecPath(process.execPath), [cliPath, "version"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 20000,
      encoding: "utf8",
    });
    const text = String(out).trim();
    if (!text || !text.includes(installed))
      return { ok: false, out: `version 输出异常（期望包含 ${installed}）：${text || "空"}` };
    return { ok: true, out: text };
  } catch (error) {
    const e = error as { stderr?: unknown; message?: string };
    return {
      ok: false,
      out: `${String(e.stderr ?? "").trim() || e.message || String(error)}`,
    };
  }
}

type SetStatus = (
  state: ApplyStatus["state"],
  message: string,
  extra?: Partial<
    Pick<ApplyStatus, "errors" | "rolledBack" | "details" | "finishedAt" | "recoveryRequired">
  >,
) => void;

function recoveryDetails(
  status: ApplyStatus,
  restored: string[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...status.details, restored, ...extra };
}

async function runRebuild(
  plan: ApplyPlan,
  id: string,
  root: string,
  setStatus: SetStatus,
  signal: AbortSignal,
): Promise<void> {
  const stagedProblem = hasStagedPackages(plan);
  if (stagedProblem) {
    const running = runningKeys();
    const text = `❌ WeMind 源码更新未执行：${stagedProblem}。旧服务未改动。`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [stagedProblem] });
    return;
  }

  const taskCheck = checkActiveApplyTasks(plan.excludeTask);
  const taskBlock = activeTaskBlockMessage(taskCheck, plan.force, "--force");
  if (taskBlock) {
    const running = runningKeys();
    const text = `❌ WeMind 源码更新未执行：${taskBlock}`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [taskBlock] });
    return;
  }

  const originalRunning = runningKeys();
  const hubWasRunning = hubIsRunning(root);
  setStatus("stopping", `准备更新，将停止 ${originalRunning.length} 个运行中的账号`, {
    details: { running: originalRunning, stopped: [] },
  });
  assertNotCancelled(signal);
  const stop = stopKeys(originalRunning, id, root, (stopped) => {
    setStatus("stopping", `正在停止账号（已停 ${stopped.length}/${originalRunning.length}）`, {
      details: { stopped },
    });
  });
  if (!stop.ok) {
    const recoverKeys = uniqueKeys([...stop.stopped, stop.failedKey]);
    const restored = await restartOld(recoverKeys, plan.runner, id, root);
    const affected = uniqueKeys([...originalRunning, ...recoverKeys]);
    const rolledBack = restored.errors.length === 0;
    const text = rolledBack
      ? `❌ WeMind 源码更新失败：停止账号 ${stop.failedKey} 失败，未改动构建文件；已尝试恢复已停服务。`
      : `⚠️ WeMind 源码更新失败：停止账号 ${stop.failedKey} 失败，且服务恢复不完整。详见 wemind update-status。`;
    notifyKeys(affected, text, id, root);
    setStatus("failed", text, {
      errors: [...restored.errors, `停止 ${stop.failedKey} 失败：${stop.msg}`],
      rolledBack,
      ...(rolledBack ? {} : { recoveryRequired: true }),
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }
  if (hubWasRunning) {
    const stopHub = stopHubForApply(root, id);
    if (!stopHub.ok) {
      const restored = await restartOld(stop.stopped, plan.runner, id, root);
      ensureHubAfterApply(plan.cliPath, id, root);
      const text = `❌ WeMind 源码更新失败：${stopHub.msg}，未改动构建文件；已尝试恢复已停服务。`;
      notifyKeys(originalRunning, text, id, root);
      setStatus("failed", text, {
        errors: [stopHub.msg, ...restored.errors],
        rolledBack: restored.errors.length === 0,
        ...(restored.errors.length ? { recoveryRequired: true } : {}),
        details: { stopped: stop.stopped, restored: restored.healthy },
      });
      return;
    }
  }
  await sleep(400, signal);
  assertNotCancelled(signal);

  setStatus("swapping", "正在替换构建产物", { details: { stopped: stop.stopped } });
  try {
    swapRebuildPackages(plan.packages ?? [], id);
  } catch (error) {
    const rollbackErrors = (error as Error & { rollbackErrors?: string[] }).rollbackErrors ?? [];
    const fileOk = rollbackErrors.length === 0;
    const restored = fileOk
      ? await restartOld(stop.stopped, plan.runner, id, root)
      : { healthy: [], errors: [] };
    const hubError =
      fileOk && restored.errors.length === 0 && hubWasRunning
        ? ensureHubAfterApply(plan.cliPath, id, root)
        : undefined;
    const errors = [
      `替换构建产物失败：${(error as Error).message}`,
      ...rollbackErrors,
      ...restored.errors,
      ...(hubError ? [hubError] : []),
    ];
    const rolledBack = fileOk && restored.errors.length === 0 && !hubError;
    const text = rolledBack
      ? `❌ WeMind 源码更新失败：替换文件失败，已恢复旧版本并重启服务。详见 wemind update-status。`
      : `❌ WeMind 源码更新失败：替换文件失败且旧版本/服务回滚不完整，未启动混合代码。详见 wemind update-status。`;
    notifyKeys(originalRunning, text, id, root);
    setStatus("failed", text, {
      errors,
      rolledBack,
      ...(rolledBack ? {} : { recoveryRequired: true }),
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }
  assertNotCancelled(signal);

  if (!plan.restart) {
    // 先落成功终态，再做备份清理：清理中途崩溃不会被下一轮误判为失败的 starting 现场而回滚出混合版本。
    setStatus(
      "success",
      hubWasRunning
        ? "源码重建完成（已按 --no-restart 不启动账号，控制 MCP hub 已停止）。"
        : "源码重建完成（已按 --no-restart 不启动账号）。",
      {
        details: { stopped: stop.stopped },
      },
    );
    const backupErrors = removeRebuildBackups(plan.packages ?? [], id);
    if (backupErrors.length > 0) {
      for (const warning of backupErrors) appendApplyLog(id, warning, root);
      setStatus(
        "success",
        `源码重建完成（已按 --no-restart 不启动账号）；注意：${backupErrors[0]}`,
        {
          details: { stopped: stop.stopped, warnings: backupErrors },
        },
      );
    }
    return;
  }

  setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号`, {
    details: { stopped: stop.stopped, started: [] },
  });
  const start = await startAndVerify(
    stop.stopped,
    plan.runner,
    id,
    root,
    undefined,
    (attempted) => {
      setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号`, {
        details: { stopped: stop.stopped, started: attempted },
      });
    },
    signal,
  );
  assertNotCancelled(signal);
  if (start.ok) {
    const hubWarning =
      start.started.length > 0 || hubWasRunning
        ? ensureHubAfterApply(plan.cliPath, id, root)
        : undefined;
    const text =
      stop.stopped.length > 0
        ? `✅ WeMind 源码更新完成，服务已恢复（重启 ${stop.stopped.length} 个账号）。`
        : "✅ WeMind 源码更新完成（当前没有运行中的账号）。";
    setStatus("success", text, {
      details: { stopped: stop.stopped, started: start.started },
    });
    notifyKeys(stop.stopped, text, id, root);
    const backupErrors = [
      ...(hubWarning ? [hubWarning] : []),
      ...removeRebuildBackups(plan.packages ?? [], id),
    ];
    if (backupErrors.length > 0) {
      for (const warning of backupErrors) appendApplyLog(id, warning, root);
      setStatus("success", `${text}（注意：${backupErrors[0]}）`, {
        details: { stopped: stop.stopped, started: start.started, warnings: backupErrors },
      });
    }
    return;
  }

  const attempted = start.attempted;
  const affected = uniqueKeys([...originalRunning, ...stop.stopped, ...attempted]);
  const stopNew = stopStarted(attempted, id, root);
  if (!stopNew.ok) {
    const text = `❌ WeMind 源码更新失败：新版本启动校验未通过，且无法停清新进程，未回滚文件（避免运行代码与文件不一致）。详见 wemind update-status。`;
    notifyKeys(affected, text, id, root);
    setStatus("failed", text, {
      errors: [...start.errors, ...stopNew.errors],
      rolledBack: false,
      recoveryRequired: true,
      details: { stopped: stop.stopped, started: attempted },
    });
    return;
  }

  const restoreErrors = restoreRebuildPackages(plan.packages ?? [], id);
  if (restoreErrors.length) {
    const text = `❌ WeMind 源码更新失败，且旧版本文件回滚不完整；未启动账号（避免运行混合代码）。详见 wemind update-status。`;
    notifyKeys(affected, text, id, root);
    setStatus("failed", text, {
      errors: [...start.errors, ...restoreErrors],
      rolledBack: false,
      recoveryRequired: true,
      details: { stopped: stop.stopped, started: attempted, restored: [] },
    });
    return;
  }

  const restored = await restartOld(stop.stopped, plan.runner, id, root);
  const hubError =
    restored.errors.length === 0 && hubWasRunning
      ? ensureHubAfterApply(plan.cliPath, id, root)
      : undefined;
  const detail = start.errors[0] ?? "启动校验未通过";
  const rolledBack = restored.errors.length === 0 && !hubError;
  const text = rolledBack
    ? `❌ WeMind 源码更新失败：新版本启动校验未通过（${detail}），已回滚旧版本并恢复 ${restored.healthy.length} 个账号。详见 wemind update-status。`
    : `⚠️ WeMind 源码更新失败且旧版本恢复不完整：${hubError ?? restored.errors[0]}。详见 wemind update-status。`;
  notifyKeys(affected, text, id, root);
  setStatus("failed", text, {
    errors: [...start.errors, ...restored.errors, ...(hubError ? [hubError] : [])],
    rolledBack,
    ...(rolledBack ? {} : { recoveryRequired: true }),
    details: { stopped: stop.stopped, started: attempted, restored: restored.healthy },
  });
}

async function runUpgrade(
  plan: ApplyPlan,
  id: string,
  root: string,
  setStatus: SetStatus,
  signal: AbortSignal,
): Promise<void> {
  const npmPlan = plan.npm;
  if (!npmPlan) {
    setStatus("failed", "升级计划缺少 npm 信息");
    return;
  }
  const taskCheck = checkActiveApplyTasks(plan.excludeTask);
  const taskBlock = activeTaskBlockMessage(taskCheck, plan.force, "--yes");
  if (taskBlock) {
    const running = runningKeys();
    const text = `❌ WeMind 升级未执行：${taskBlock}`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [taskBlock] });
    return;
  }

  const npmPrefix = npmPlan.prefix ?? npmPrefixFromRoot(npmPlan.root);
  // 计划在延迟前已经核对过目标版本：安装时用锁定版本，不用可能漂移的 tag。
  const targetSpec = npmPlan.targetVersion ?? npmPlan.tag;
  const tuiTargetSpec = npmPlan.tui
    ? (npmPlan.tui.targetVersion ?? npmPlan.targetVersion ?? npmPlan.tag)
    : undefined;
  const originalRunning = runningKeys();
  const hubWasRunning = hubIsRunning(root);
  setStatus("stopping", `准备升级，将停止 ${originalRunning.length} 个运行中的账号`, {
    details: { running: originalRunning, stopped: [] },
  });
  assertNotCancelled(signal);
  const stop = stopKeys(originalRunning, id, root, (stopped) => {
    setStatus("stopping", `正在停止账号（已停 ${stopped.length}/${originalRunning.length}）`, {
      details: { stopped },
    });
  });
  if (!stop.ok) {
    const recoverKeys = uniqueKeys([...stop.stopped, stop.failedKey]);
    const restored = await restartOld(recoverKeys, plan.runner, id, root);
    const affected = uniqueKeys([...originalRunning, ...recoverKeys]);
    const rolledBack = restored.errors.length === 0;
    const text = rolledBack
      ? `❌ WeMind 升级失败：停止账号 ${stop.failedKey} 失败，未安装新版本；已尝试恢复已停服务。`
      : `⚠️ WeMind 升级失败：停止账号 ${stop.failedKey} 失败，且服务恢复不完整。详见 wemind update-status。`;
    notifyKeys(affected, text, id, root);
    setStatus("failed", text, {
      errors: [...restored.errors, `停止 ${stop.failedKey} 失败：${stop.msg}`],
      rolledBack,
      ...(rolledBack ? {} : { recoveryRequired: true }),
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }
  if (hubWasRunning) {
    const stopHub = stopHubForApply(root, id);
    if (!stopHub.ok) {
      const restored = await restartOld(stop.stopped, plan.runner, id, root);
      ensureHubAfterApply(plan.cliPath, id, root);
      const text = `❌ WeMind 升级失败：${stopHub.msg}，未安装新版本；已尝试恢复已停服务。`;
      notifyKeys(originalRunning, text, id, root);
      setStatus("failed", text, {
        errors: [stopHub.msg, ...restored.errors],
        rolledBack: restored.errors.length === 0,
        ...(restored.errors.length ? { recoveryRequired: true } : {}),
        details: { stopped: stop.stopped, restored: restored.healthy },
      });
      return;
    }
  }
  assertNotCancelled(signal);

  setStatus("installing", `正在安装 @wemind/cli@${targetSpec}`, {
    details: { stopped: stop.stopped },
  });
  const install = runNpm(["install", "-g", `@wemind/cli@${targetSpec}`], id, root, npmPrefix);
  assertNotCancelled(signal);
  if (!install.ok) {
    // npm 失败：确认旧版本文件仍在；若被破坏则重装旧版本，校验通过后才恢复服务。
    const oldIntact = verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion);
    const recoverErrors: string[] = [];
    let oldCliOk = oldIntact.ok;
    if (!oldCliOk) {
      appendApplyLog(id, `旧版本文件可能受损（${oldIntact.out}），尝试重装旧版本`, root);
      const reinstall = runNpm(
        ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      const verified = reinstall.ok
        ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
        : { ok: false, out: reinstall.out };
      oldCliOk = verified.ok;
      if (!oldCliOk) recoverErrors.push(`重装旧版本失败：${verified.out}`);
    }
    const restored = oldCliOk
      ? await restartOld(stop.stopped, plan.runner, id, root)
      : { healthy: [], errors: [] };
    const hubError =
      oldCliOk && restored.errors.length === 0 && hubWasRunning
        ? ensureHubAfterApply(plan.cliPath, id, root)
        : undefined;
    const rolledBack = oldCliOk && restored.errors.length === 0 && !hubError;
    const text = rolledBack
      ? `❌ WeMind 升级失败：npm 安装失败，旧版本已保留并恢复服务。详见 wemind update-status。`
      : `⚠️ WeMind 升级失败且旧版本/服务恢复不完整。详见 wemind update-status。`;
    notifyKeys(originalRunning, text, id, root);
    setStatus("failed", text, {
      errors: [
        `npm install 失败：${install.out.slice(-1000)}`,
        ...recoverErrors,
        ...restored.errors,
        ...(hubError ? [hubError] : []),
      ],
      rolledBack,
      ...(rolledBack ? {} : { recoveryRequired: true }),
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }

  const warnings: string[] = [];
  if (npmPlan.tui) {
    const tuiInstall = runNpm(
      ["install", "-g", `@wemind/tui@${tuiTargetSpec}`],
      id,
      root,
      npmPrefix,
    );
    if (!tuiInstall.ok) {
      warnings.push("TUI 升级失败（不影响 CLI）");
      appendApplyLog(id, "TUI 升级失败（不影响 CLI）", root);
    }
  }
  assertNotCancelled(signal);

  const verifyNew = verifyCli(plan.cliPath, npmPlan.root, npmPlan.targetVersion);
  if (!verifyNew.ok) {
    const rollbackErrors: string[] = [];
    const reinstallOld = runNpm(
      ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    const verifiedOld = reinstallOld.ok
      ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
      : { ok: false, out: reinstallOld.out };
    const oldCliOk = verifiedOld.ok;
    if (!oldCliOk) rollbackErrors.push(`回滚到 ${npmPlan.oldVersion} 失败：${verifiedOld.out}`);
    if (npmPlan.tui) {
      const tuiRollback = runNpm(
        ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      if (!tuiRollback.ok) warnings.push("TUI 回滚失败（不影响 CLI）");
    }
    const restored = oldCliOk
      ? await restartOld(stop.stopped, plan.runner, id, root)
      : { healthy: [], errors: [] };
    const hubError =
      oldCliOk && restored.errors.length === 0 && hubWasRunning
        ? ensureHubAfterApply(plan.cliPath, id, root)
        : undefined;
    const rolledBack =
      oldCliOk && rollbackErrors.length === 0 && restored.errors.length === 0 && !hubError;
    const text = rolledBack
      ? `❌ WeMind 升级失败：新版本校验未通过，已回滚并恢复旧版本服务。详见 wemind update-status。`
      : `❌ WeMind 升级失败，新版本校验未通过且回滚不完整。详见 wemind update-status。`;
    notifyKeys(originalRunning, text, id, root);
    setStatus("failed", text, {
      errors: [
        `新版本校验失败：${verifyNew.out}`,
        ...rollbackErrors,
        ...restored.errors,
        ...(hubError ? [hubError] : []),
      ],
      rolledBack,
      ...(rolledBack ? {} : { recoveryRequired: true }),
      details: { stopped: stop.stopped, restored: restored.healthy, warnings },
    });
    return;
  }

  assertNotCancelled(signal);
  const newVersion = installedCliVersion(npmPlan.root) ?? npmPlan.targetVersion ?? "新版本";
  if (!plan.restart) {
    const text = hubWasRunning
      ? `升级完成（CLI ${newVersion}）；按 --no-restart 未启动之前运行的账号，控制 MCP hub 已停止。`
      : `升级完成（CLI ${newVersion}）；按 --no-restart 未启动之前运行的账号。`;
    setStatus("success", text, { details: { stopped: stop.stopped, warnings } });
    return;
  }

  setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号（CLI ${newVersion}）`, {
    details: { stopped: stop.stopped, started: [] },
  });
  const start = await startAndVerify(
    stop.stopped,
    plan.runner,
    id,
    root,
    npmPlan.targetVersion ?? newVersion,
    (attempted) => {
      setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号（CLI ${newVersion}）`, {
        details: { stopped: stop.stopped, started: attempted },
      });
    },
    signal,
  );
  assertNotCancelled(signal);
  if (start.ok) {
    const hubWarning =
      start.started.length > 0 || hubWasRunning
        ? ensureHubAfterApply(plan.cliPath, id, root)
        : undefined;
    if (hubWarning) warnings.push(hubWarning);
    const text =
      stop.stopped.length > 0
        ? `✅ WeMind 已升级到 v${newVersion}，服务已恢复（重启 ${stop.stopped.length} 个账号）。`
        : `✅ WeMind 已升级到 v${newVersion}（当前没有运行中的账号）。`;
    notifyKeys(stop.stopped, text, id, root);
    setStatus("success", hubWarning ? `${text}（注意：${hubWarning}）` : text, {
      details: { stopped: stop.stopped, started: start.started, warnings },
    });
    return;
  }

  const attempted = start.attempted;
  const affected = uniqueKeys([...originalRunning, ...stop.stopped, ...attempted]);
  const stopNew = stopStarted(attempted, id, root);
  if (!stopNew.ok) {
    const text = `❌ WeMind 升级后启动校验失败，且无法停清新进程，未回滚 CLI（避免运行代码与文件不一致）。详见 wemind update-status。`;
    notifyKeys(affected, text, id, root);
    setStatus("failed", text, {
      errors: [...start.errors, ...stopNew.errors],
      rolledBack: false,
      recoveryRequired: true,
      details: { stopped: stop.stopped, started: attempted, warnings },
    });
    return;
  }

  const rollbackErrors: string[] = [];
  const reinstallOld = runNpm(
    ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
    id,
    root,
    npmPrefix,
  );
  const verifyOld = reinstallOld.ok
    ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
    : { ok: false, out: reinstallOld.out };
  const oldCliOk = verifyOld.ok;
  if (!oldCliOk) rollbackErrors.push(`回滚旧版本失败：${verifyOld.out}`);
  if (npmPlan.tui) {
    const tuiRollback = runNpm(
      ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    if (!tuiRollback.ok) warnings.push("TUI 回滚失败（不影响 CLI）");
  }
  const restored = oldCliOk
    ? await restartOld(stop.stopped, plan.runner, id, root)
    : { healthy: [], errors: [] };
  const hubError =
    oldCliOk && rollbackErrors.length === 0 && restored.errors.length === 0 && hubWasRunning
      ? ensureHubAfterApply(plan.cliPath, id, root)
      : undefined;
  const rolledBack =
    oldCliOk && rollbackErrors.length === 0 && restored.errors.length === 0 && !hubError;
  const detail = start.errors[0] ?? "启动校验未通过";
  const text = rolledBack
    ? `❌ WeMind 升级到 v${newVersion} 后启动校验未通过（${detail}），已回滚到 v${npmPlan.oldVersion} 并恢复服务。详见 wemind update-status。`
    : `⚠️ WeMind 升级到 v${newVersion} 失败，且旧版本恢复不完整。详见 wemind update-status。`;
  notifyKeys(affected, text, id, root);
  setStatus("failed", text, {
    errors: [
      ...start.errors,
      ...rollbackErrors,
      ...restored.errors,
      ...(hubError ? [hubError] : []),
    ],
    rolledBack,
    ...(rolledBack ? {} : { recoveryRequired: true }),
    details: { stopped: stop.stopped, started: attempted, restored: restored.healthy, warnings },
  });
}

type RecoveryResult = {
  errors: string[];
  restored: string[];
  notify: string[];
};

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
}

/**
 * 根据持久化的阶段与 stopped 列表恢复一次中断的更新：
 * 能安全回滚就先停掉新进程、回滚文件/CLI，再重启之前停掉的旧服务。
 * errors 为空才表示文件与受影响服务都恢复到位。
 */
async function recoverInterrupted(
  plan: ApplyPlan,
  status: ApplyStatus,
  root: string,
): Promise<RecoveryResult> {
  const id = plan.id;
  const stopped = stringList(status.details?.stopped);
  const originalRunning = stringList(status.details?.running);
  const oldKeys = uniqueKeys([...stopped, ...originalRunning]);
  const started = stringList(status.details?.started);
  const errors: string[] = [];
  if (status.state === "waiting" || status.state === "scheduled" || status.state === "building") {
    return { errors, restored: [], notify: oldKeys };
  }
  const notify = uniqueKeys([...oldKeys, ...started]);

  if (plan.kind === "rebuild") {
    if (status.state === "starting") {
      const stopNew = stopStarted(uniqueKeys([...started, ...oldKeys]), id, root);
      if (!stopNew.ok) {
        errors.push(...stopNew.errors);
        return { errors, restored: [], notify };
      }
    }
    if (status.state === "swapping" || status.state === "starting") {
      const restoreErrors = restoreRebuildPackages(plan.packages ?? [], id);
      if (restoreErrors.length) {
        errors.push(...restoreErrors);
        return { errors, restored: [], notify };
      }
    }
    const restored = await restartOld(oldKeys, plan.runner, id, root);
    errors.push(...restored.errors);
    return { errors, restored: restored.healthy, notify };
  }

  // upgrade
  const npmPlan = plan.npm;
  if (!npmPlan) {
    errors.push("升级计划缺少 npm 信息，无法自动回滚");
    return { errors, restored: [], notify };
  }
  const npmPrefix = npmPlan.prefix ?? npmPrefixFromRoot(npmPlan.root);
  if (status.state === "starting") {
    const stopNew = stopStarted(uniqueKeys([...started, ...oldKeys]), id, root);
    if (!stopNew.ok) {
      errors.push(...stopNew.errors);
      return { errors, restored: [], notify };
    }
  }
  if (status.state === "installing" || status.state === "starting") {
    const oldOk = verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion);
    if (!oldOk.ok) {
      appendApplyLog(
        id,
        `恢复旧版本 CLI：当前校验失败（${oldOk.out}），重装 ${npmPlan.oldVersion}`,
        root,
      );
      const reinstall = runNpm(
        ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      const verified = reinstall.ok
        ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
        : { ok: false, out: reinstall.out };
      if (!verified.ok) {
        errors.push(`回滚旧版本 CLI 失败：${verified.out}`);
        return { errors, restored: [], notify };
      }
    }
    if (npmPlan.tui) {
      const tuiRollback = runNpm(
        ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      if (!tuiRollback.ok) {
        appendApplyLog(id, `TUI 回滚失败（不影响 CLI）：${tuiRollback.out.slice(-300)}`, root);
      }
    }
  }
  const restored = await restartOld(oldKeys, plan.runner, id, root);
  errors.push(...restored.errors);
  return { errors, restored: restored.healthy, notify };
}

/**
 * 状态文件缺失/损坏时，依据 plan 与磁盘/已装版本保守恢复。
 * 无法确认文件现状时返回错误，由调用方保留更新锁。
 */
async function recoverUnknownApply(plan: ApplyPlan, root: string): Promise<RecoveryResult> {
  const id = plan.id;
  const hinted = uniqueKeys(plan.runningHint ?? []);
  const affected = hinted.length > 0 ? hinted : runningKeys();
  const errors: string[] = [];
  const notify = affected;

  if (plan.kind === "rebuild") {
    const packages = plan.packages ?? [];
    if (!packages.length) {
      const restored = await restartOld(affected, plan.runner, id, root);
      errors.push(...restored.errors);
      return { errors, restored: restored.healthy, notify };
    }
    const hasBackup = packages.some((pkg) => fs.existsSync(pkg.backupDir));
    const allStaged = packages.every((pkg) => fs.existsSync(pkg.stagedDir));
    if (!hasBackup && allStaged) {
      // 新产物还在准备目录，dist 尚未被替换：只需把受影响账号恢复运行。
      const restored = await restartOld(affected, plan.runner, id, root);
      errors.push(...restored.errors);
      return { errors, restored: restored.healthy, notify };
    }
    if (!hasBackup && !allStaged) {
      errors.push("状态文件缺失，且构建目录已不在准备状态，无法确认是否已替换构建产物");
      return { errors, restored: [], notify };
    }
    const stopNew = stopStarted(affected, id, root);
    if (!stopNew.ok) {
      errors.push(...stopNew.errors);
      return { errors, restored: [], notify };
    }
    const restoreErrors = restoreRebuildPackages(packages, id);
    if (restoreErrors.length) {
      errors.push(...restoreErrors);
      return { errors, restored: [], notify };
    }
    const restored = await restartOld(affected, plan.runner, id, root);
    errors.push(...restored.errors);
    return { errors, restored: restored.healthy, notify };
  }

  const npmPlan = plan.npm;
  if (!npmPlan) {
    errors.push("升级计划缺少 npm 信息，无法自动恢复");
    return { errors, restored: [], notify };
  }
  const npmPrefix = npmPlan.prefix ?? npmPrefixFromRoot(npmPlan.root);
  const stopRunning = stopStarted(affected, id, root);
  if (!stopRunning.ok) {
    errors.push(...stopRunning.errors);
    return { errors, restored: [], notify };
  }

  const installed = installedCliVersion(npmPlan.root);
  let oldCliOk =
    installed === npmPlan.oldVersion &&
    verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion).ok;
  if (!oldCliOk) {
    const reinstall = runNpm(
      ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    const verified = reinstall.ok
      ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
      : { ok: false, out: reinstall.out };
    oldCliOk = verified.ok;
    if (!oldCliOk) errors.push(`恢复旧版本 CLI 失败：${verified.out}`);
  }
  if (npmPlan.tui) {
    const tuiRollback = runNpm(
      ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    if (!tuiRollback.ok) {
      appendApplyLog(id, `TUI 恢复旧版本失败（不影响 CLI）：${tuiRollback.out.slice(-300)}`, root);
    }
  }
  if (!oldCliOk) return { errors, restored: [], notify };
  const restored = await restartOld(affected, plan.runner, id, root);
  errors.push(...restored.errors);
  return { errors, restored: restored.healthy, notify };
}

const SCHEDULE_GRACE_MS = 2 * 60 * 1000;

export async function recoverStaleApply(root: string = WEMIND_ROOT): Promise<string | null> {
  const lockFile = applyLockPath(root);
  if (!fs.existsSync(lockFile)) return null;
  const lock = readApplyLock(root);
  if (!lock) {
    return `apply.lock 损坏或为空，已保留更新锁；请检查 ${lockFile} 与 wemind update-status。`;
  }
  const owner = lockOwnerState(lock.pid);
  if (owner === "live" || owner === "unknown") return null;

  const initialStatus = readApplyStatus(lock.id, root);
  if (initialStatus?.recoveryRequired || initialStatus?.rolledBack === false) {
    return `上次更新 ${lock.id} 恢复未完成，已保留更新锁；请检查 wemind update-status 与日志。`;
  }
  if (
    initialStatus &&
    !initialStatus.finishedAt &&
    (initialStatus.state === "scheduled" ||
      initialStatus.state === "waiting" ||
      initialStatus.state === "building") &&
    Date.now() - initialStatus.updatedAt < SCHEDULE_GRACE_MS
  ) {
    return null; // 正常调度交接的短暂窗口
  }
  if (!tryClaimRunner(lock.id, root, process.pid)) return null;
  try {
    // 拿到认领后再读一次，避免与刚启动的编排器/其它恢复进程并发。
    const liveLock = readApplyLock(root);
    if (!liveLock || liveLock.id !== lock.id) return null;
    const liveOwner = lockOwnerState(liveLock.pid);
    if (liveOwner === "live" || liveOwner === "unknown") return null;
    const status = readApplyStatus(lock.id, root);
    if (status?.recoveryRequired || status?.rolledBack === false) {
      return `上次更新 ${lock.id} 恢复未完成，已保留更新锁；请检查 wemind update-status 与日志。`;
    }
    const plan = readApplyPlan(lock.id, root);

    if (status && (status.finishedAt || status.state === "success" || status.state === "failed")) {
      // 已完成且不需要恢复：只清理遗留锁。
      releaseApplyLock(lock.id, root);
      return `已清理上次更新 ${lock.id} 遗留的锁（未执行服务改动）。`;
    }
    if (!status) {
      if (!plan) {
        return "更新状态与计划文件均缺失/损坏，无法确认现场，已保留更新锁等待人工检查。";
      }
      const rec = await recoverUnknownApply(plan, root);
      const now = Date.now();
      const ok = rec.errors.length === 0;
      const text = ok
        ? "上次更新中断且状态丢失，已按计划与文件现状保守恢复并校验服务。"
        : `上次更新中断且状态丢失，保守恢复不完整：${rec.errors[0]}`;
      writeApplyStatus(
        {
          id: plan.id,
          kind: plan.kind,
          state: "failed",
          createdAt: plan.createdAt,
          updatedAt: now,
          finishedAt: now,
          message: text,
          errors: ok ? [] : rec.errors,
          rolledBack: ok,
          ...(ok ? {} : { recoveryRequired: true }),
          details: { restored: rec.restored },
        },
        root,
      );
      appendApplyLog(lock.id, text, root);
      notifyKeys(rec.notify, text, lock.id, root);
      if (ok) releaseApplyLock(lock.id, root);
      return text;
    }
    if (!plan) {
      const now = Date.now();
      const text = "上次更新中断，且计划文件已丢失，无法自动回滚。";
      writeApplyStatus(
        {
          ...status,
          state: "failed",
          message: text,
          updatedAt: now,
          finishedAt: now,
          errors: [...status.errors, "计划文件丢失"],
          rolledBack: false,
          recoveryRequired: true,
        },
        root,
      );
      appendApplyLog(lock.id, text, root);
      notifyKeys(runningKeys(), text, lock.id, root);
      return text;
    }
    if (status.state === "waiting" || status.state === "scheduled" || status.state === "building") {
      const now = Date.now();
      const text = `上次更新中断（阶段 ${status.state}，服务未改动）。`;
      writeApplyStatus(
        {
          ...status,
          state: "failed",
          message: text,
          updatedAt: now,
          finishedAt: now,
          errors: [...status.errors, text],
          rolledBack: true,
          details: { ...status.details, restored: [] },
        },
        root,
      );
      notifyKeys(plan.runningHint ?? runningKeys(), text, lock.id, root);
      releaseApplyLock(lock.id, root);
      return text;
    }
    let rec: RecoveryResult;
    try {
      rec = await recoverInterrupted(plan, status, root);
    } catch (error) {
      rec = { errors: [(error as Error).message], restored: [], notify: runningKeys() };
    }
    const now = Date.now();
    const ok = rec.errors.length === 0;
    const text = ok
      ? "上次更新中断，已自动恢复旧版本并重启服务。"
      : `上次更新中断，自动恢复不完整：${rec.errors[0]}`;
    writeApplyStatus(
      {
        ...status,
        state: "failed",
        message: text,
        updatedAt: now,
        finishedAt: now,
        errors: ok ? [] : rec.errors,
        rolledBack: ok,
        ...(ok ? {} : { recoveryRequired: true }),
        details: recoveryDetails(status, rec.restored),
      },
      root,
    );
    appendApplyLog(lock.id, text, root);
    notifyKeys(rec.notify, text, lock.id, root);
    if (ok) releaseApplyLock(lock.id, root);
    return text;
  } catch (error) {
    const text = `上次更新恢复异常：${(error as Error).message}，已保留更新锁等待人工检查。`;
    try {
      appendApplyLog(lock.id, text, root);
    } catch {
      /* ignore */
    }
    return text;
  } finally {
    releaseRunnerClaim(lock.id, root);
  }
}

/**
 * 内部命令 `wemind _apply <id>`：由系统调度器以独立进程启动。
 * 延迟等待后停止旧服务、换代码/装 CLI、启动并校验；失败按阶段回滚并通知用户。
 */
export async function runApplyOrchestrator(
  id: string,
  opts: { root?: string; delayMs?: number } = {},
): Promise<{ ok: boolean; status?: ApplyStatus }> {
  const root = opts.root ?? WEMIND_ROOT;
  const plan = readApplyPlan(id, root);
  if (!plan) {
    process.exitCode = 1;
    return { ok: false };
  }
  const existingStatus = readApplyStatus(id, root);
  if (
    existingStatus &&
    (existingStatus.finishedAt ||
      existingStatus.state === "success" ||
      existingStatus.state === "failed")
  ) {
    if (existingStatus.recoveryRequired || existingStatus.rolledBack === false) {
      // 回滚不完整的现场必须保留更新锁，阻止后续更新覆盖。
      process.exitCode = 1;
      return { ok: false, status: existingStatus };
    }
    releaseApplyLock(id, root);
    process.exitCode = existingStatus.state === "success" ? 0 : 1;
    return { ok: existingStatus.state === "success", status: existingStatus };
  }

  if (!tryClaimRunner(id, root, process.pid)) {
    appendApplyLog(id, `另一个编排进程已认领 ${id}，本进程退出`, root);
    process.exitCode = 1;
    return { ok: false };
  }

  let adopted = false;
  let status: ApplyStatus = existingStatus ?? {
    id,
    kind: plan.kind,
    state: "scheduled",
    createdAt: plan.createdAt,
    updatedAt: Date.now(),
    message: "已排期",
    errors: [],
  };
  let controller: AbortController | null = null;
  let onSignal: (() => void) | null = null;

  const shouldKeepLock = (): boolean =>
    status.state === "failed" && (status.recoveryRequired === true || status.rolledBack === false);

  try {
    try {
      adoptApplyLock(id, plan.kind, root);
      adopted = true;
    } catch (error) {
      appendApplyLog(id, `接管锁失败：${(error as Error).message}`, root);
      process.exitCode = 1;
      return { ok: false };
    }

    const setStatus: SetStatus = (state, message, extra = {}) => {
      status = {
        ...status,
        state,
        message,
        updatedAt: Date.now(),
        errors: extra.errors ?? status.errors,
        ...(extra.rolledBack !== undefined ? { rolledBack: extra.rolledBack } : {}),
        ...(extra.recoveryRequired !== undefined
          ? { recoveryRequired: extra.recoveryRequired }
          : {}),
        ...(extra.details ? { details: { ...status.details, ...extra.details } } : {}),
        ...(extra.finishedAt ? { finishedAt: extra.finishedAt } : {}),
      };
      if (state === "success" || state === "failed") {
        status.finishedAt = status.finishedAt ?? Date.now();
        status.updatedAt = Date.now();
      }
      writeApplyStatus(status, root);
      appendApplyLog(id, `[${state}] ${message}`, root);
    };

    const recoveryMode = process.env.WEMIND_APPLY_RECOVERY === "1";
    if (recoveryMode || (existingStatus && existingStatus.state !== "scheduled")) {
      // 重复触发/系统恢复：旧编排进程已退出，按持久化阶段恢复并把本次结束为 failed。
      let rec: RecoveryResult;
      try {
        rec = existingStatus
          ? await recoverInterrupted(plan, existingStatus, root)
          : await recoverUnknownApply(plan, root);
      } catch (error) {
        rec = { errors: [(error as Error).message], restored: [], notify: runningKeys() };
      }
      const now = Date.now();
      const ok = rec.errors.length === 0;
      const base = existingStatus
        ? `上次更新中断（阶段 ${existingStatus.state}）`
        : "上次更新中断且状态丢失";
      const text = ok
        ? `${base}，已恢复旧版本并重启服务。`
        : `${base}，自动恢复不完整：${rec.errors[0]}`;
      status = {
        ...(existingStatus ?? status),
        state: "failed",
        message: text,
        updatedAt: now,
        finishedAt: now,
        errors: ok ? [] : rec.errors,
        rolledBack: ok,
        ...(ok ? {} : { recoveryRequired: true }),
        details: {
          ...existingStatus?.details,
          restored: rec.restored,
        },
      };
      writeApplyStatus(status, root);
      appendApplyLog(id, text, root);
      notifyKeys(rec.notify.length ? rec.notify : runningKeys(), text, id, root);
      process.exitCode = 1;
      return { ok: false, status };
    }

    controller = new AbortController();
    const signal = controller.signal;
    onSignal = () => {
      if (signal.aborted) return; // 防重入：恢复期间继续忽略后续信号
      appendApplyLog(id, `收到中断信号，将停止继续执行并恢复当前阶段（${status.state}）`, root);
      controller?.abort();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const delaySec = Math.max(0, plan.delaySec);
    const delayMs = opts.delayMs ?? delaySec * 1000;
    const initialState = delayMs > 0 ? "waiting" : "scheduled";
    status = {
      ...status,
      state: initialState,
      updatedAt: Date.now(),
      message: `等待 ${delaySec} 秒后开始执行`,
    };
    writeApplyStatus(status, root);
    appendApplyLog(id, `已接管（pid ${process.pid}），等待 ${delaySec} 秒后执行`, root);
    if (delayMs > 0) await sleep(delayMs, signal);
    assertNotCancelled(signal);

    const setWithFinish: SetStatus = (state, message, extra = {}) => {
      setStatus(state, message, {
        ...extra,
        ...(state === "success" || state === "failed" ? { finishedAt: Date.now() } : {}),
      });
    };

    if (plan.kind === "rebuild") await runRebuild(plan, id, root, setWithFinish, signal);
    else await runUpgrade(plan, id, root, setWithFinish, signal);

    process.exitCode = status.state === "success" ? 0 : 1;
    return { ok: status.state === "success", status };
  } catch (error) {
    const cancelled = error instanceof ApplyCancelledError;
    const base = cancelled
      ? `更新收到中断信号，开始恢复当前阶段（${status.state}）`
      : `编排器异常终止：${(error as Error).message}`;
    appendApplyLog(id, base, root);
    let rec: RecoveryResult = { errors: [], restored: [], notify: [] };
    if (adopted) {
      try {
        rec = await recoverInterrupted(plan, status, root);
      } catch (recoverError) {
        rec = { errors: [(recoverError as Error).message], restored: [], notify: runningKeys() };
      }
    }
    const ok = rec.errors.length === 0;
    const untouched = ["scheduled", "waiting", "building"].includes(status.state);
    const text = ok
      ? cancelled
        ? untouched
          ? `${base}；在改动服务前取消，服务保持原样。详见 wemind update-status。`
          : `${base}；已停止/回滚新版本并尝试恢复原服务，请查看通知确认。详见 wemind update-status。`
        : `${base}；已自动回滚旧版本并校验/恢复服务。详见 wemind update-status。`
      : `${base}；自动恢复不完整：${rec.errors[0]}。详见 wemind update-status。`;
    status = {
      ...status,
      state: "failed",
      message: text,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
      errors: ok ? [] : rec.errors,
      rolledBack: ok,
      ...(ok ? {} : { recoveryRequired: true }),
      details: { ...status.details, restored: rec.restored },
    };
    try {
      writeApplyStatus(status, root);
      appendApplyLog(id, text, root);
      notifyKeys(rec.notify.length ? rec.notify : runningKeys(), text, id, root);
    } catch {
      /* ignore */
    }
    process.exitCode = 1;
    return { ok: false, status };
  } finally {
    if (onSignal) {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    releaseRunnerClaim(id, root);
    if (adopted && !shouldKeepLock()) releaseApplyLock(id, root);
  }
}

export function isApplyRunning(root: string = WEMIND_ROOT): boolean {
  const file = applyLockPath(root);
  if (!fs.existsSync(file)) return false;
  if (!applyLockIsActive(root)) return false;
  const lock = readApplyLock(root);
  return !lock || fs.existsSync(applyDir(lock.id, root));
}
