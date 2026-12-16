import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { accountDir, listAccounts, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { writeApplyNotice } from "../shared/apply-notice.js";
import { isAlive } from "../shared/process/proc-identity.js";
import { loadTaskStore } from "../tasks/task-store.js";
import { bridgePidOf } from "../ipc/control-bridge.js";
import { readPid } from "./cli-context.js";
import { existingDaemon, startDaemon, stopDaemon } from "./process-lifecycle.js";
import {
  adoptApplyLock,
  appendApplyLog,
  applyDir,
  applyLockIsActive,
  isPidAlive,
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
  failedKey?: string;
  errors: string[];
};

type NpmResult = { ok: boolean; out: string };

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export function swapRebuildPackages(packages: ApplyPackage[]): void {
  // 准备：先确认所有新产物在位、清掉旧备份；任何一步失败都不动 dist。
  for (const pkg of packages) {
    if (!fs.existsSync(pkg.stagedDir)) throw new Error(`新构建目录不存在：${pkg.stagedDir}`);
    if (
      !fs.existsSync(path.join(pkg.stagedDir, pkg.name === "wechat-daemon" ? "cli.js" : "index.js"))
    )
      throw new Error(`新构建缺少入口文件：${pkg.stagedDir}`);
    if (fs.existsSync(pkg.backupDir)) fs.rmSync(pkg.backupDir, { recursive: true, force: true });
  }

  const done: ApplyPackage[] = [];
  try {
    for (const pkg of packages) {
      const hadDist = pkg.hadDist && fs.existsSync(pkg.distDir);
      if (hadDist) fs.renameSync(pkg.distDir, pkg.backupDir);
      try {
        fs.renameSync(pkg.stagedDir, pkg.distDir);
      } catch (error) {
        // 当前包只挪了旧 dist，先放回去再交给外层回滚已完成的包。
        if (hadDist && fs.existsSync(pkg.backupDir) && !fs.existsSync(pkg.distDir))
          fs.renameSync(pkg.backupDir, pkg.distDir);
        throw error;
      }
      done.push({ ...pkg, hadDist });
    }
  } catch (error) {
    const rollbackErrors = restoreRebuildPackages(packages);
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
 */
export function restoreRebuildPackages(packages: ApplyPackage[]): string[] {
  const errors: string[] = [];
  for (const pkg of [...packages].reverse()) {
    try {
      if (fs.existsSync(pkg.backupDir)) {
        if (fs.existsSync(pkg.distDir)) fs.rmSync(pkg.distDir, { recursive: true, force: true });
        fs.renameSync(pkg.backupDir, pkg.distDir);
        continue;
      }
      if (!pkg.hadDist && fs.existsSync(pkg.distDir) && !fs.existsSync(pkg.stagedDir)) {
        fs.rmSync(pkg.distDir, { recursive: true, force: true });
      }
    } catch (error) {
      errors.push(`${pkg.name} 回滚失败：${(error as Error).message}`);
    }
  }
  return errors;
}

function activeTaskCount(): number {
  let total = 0;
  for (const account of listAccounts()) {
    try {
      const store = loadTaskStore(accountDir(account.key));
      total += store.tasks.filter(
        (task) =>
          task.status === "pending" || task.status === "running" || task.status === "waiting",
      ).length;
    } catch {
      /* 读不了的账号不阻断计数 */
    }
  }
  return total;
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
  for (const key of keys) {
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
 * 就绪校验：daemon 活着、控制桥写入的 pid 对上、UI health（若启用）返回同一个 pid，
 * 且连续稳定一小段时间（防刚启动就崩溃/假就绪）。
 */
export async function waitDaemonReady(
  key: string,
  opts: { timeoutMs?: number; stableMs?: number; expectedVersion?: string } = {},
): Promise<{ ok: boolean; reason?: string; pid?: number }> {
  const timeoutMs = opts.timeoutMs ?? 30000;
  const stableMs = opts.stableMs ?? 2000;
  const dir = accountDir(key);
  const deadline = Date.now() + timeoutMs;
  let healthySince: number | null = null;
  let lastReason = "daemon 未启动";
  while (Date.now() < deadline) {
    const pid = readPid(dir, "daemon.pid");
    if (!pid) {
      lastReason = "daemon.pid 尚未写入";
      healthySince = null;
      await sleep(300);
      continue;
    }
    if (!isAlive(pid)) {
      lastReason = `进程 ${pid} 已退出`;
      return { ok: false, reason: lastReason, pid };
    }
    if (bridgePidOf(dir) !== pid) {
      lastReason = "控制桥尚未就绪";
      healthySince = null;
      await sleep(300);
      continue;
    }
    if (!uiDisabled()) {
      const runtime = readUiRuntime(dir);
      if (!runtime || runtime.pid !== pid || !runtime.port) {
        lastReason = "UI 服务尚未就绪";
        healthySince = null;
        await sleep(300);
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
        lastReason = `health 请求失败：${(error as Error).message}`;
      }
      if (!healthOk) {
        healthySince = null;
        await sleep(300);
        continue;
      }
    }
    if (healthySince === null) healthySince = Date.now();
    if (Date.now() - healthySince >= stableMs) {
      if (!isAlive(pid) || bridgePidOf(dir) !== pid) {
        return { ok: false, reason: `校验期间进程 ${pid} 退出或控制桥丢失`, pid };
      }
      return { ok: true, pid };
    }
    await sleep(300);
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
): Promise<StartResult> {
  const started: string[] = [];
  const errors: string[] = [];
  for (const key of keys) {
    let result: { ok: boolean; msg: string; already?: boolean };
    try {
      result = startDaemon(key, runner);
    } catch (error) {
      result = { ok: false, msg: (error as Error).message };
    }
    if (!result.ok || result.already) {
      const msg = result.already
        ? `账号 ${key} 启动时发现已有进程（未确认是本次新进程）`
        : `账号 ${key} 启动失败：${result.msg}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      return { ok: false, started, failedKey: key, errors };
    }
    onAttempted?.([...started, key]);
    const ready = await waitDaemonReady(key, { expectedVersion });
    if (!ready.ok) {
      const msg = `账号 ${key} 启动后校验失败：${ready.reason}`;
      errors.push(msg);
      appendApplyLog(id, msg, root);
      return { ok: false, started, failedKey: key, errors };
    }
    started.push(key);
    appendApplyLog(id, `账号 ${key} 已启动并通过就绪校验（pid ${ready.pid}）`, root);
  }
  return { ok: true, started, errors };
}

function stopStarted(keys: string[], id: string, root: string): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  for (const key of keys) {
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
  for (const key of keys) {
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
    const out = execFileSync(process.execPath, [cliPath, "version"], {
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

async function runRebuild(
  plan: ApplyPlan,
  id: string,
  root: string,
  setStatus: SetStatus,
): Promise<void> {
  const stagedProblem = hasStagedPackages(plan);
  if (stagedProblem) {
    const running = runningKeys();
    const text = `❌ WeMind 源码更新未执行：${stagedProblem}。旧服务未改动。`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [stagedProblem] });
    return;
  }

  const active = activeTaskCount();
  if (active > 0 && !plan.force) {
    const running = runningKeys();
    const text = `❌ WeMind 源码更新未执行：还有 ${active} 个未完成任务。服务未中断；等任务结束或加 --force 重试。`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [`仍有 ${active} 个未完成任务`] });
    return;
  }

  const running = runningKeys();
  setStatus("stopping", `准备更新，将停止 ${running.length} 个运行中的账号`, {
    details: { running, stopped: [] },
  });
  const stop = stopKeys(running, id, root, (stopped) => {
    setStatus("stopping", `正在停止账号（已停 ${stopped.length}/${running.length}）`, {
      details: { stopped },
    });
  });
  if (!stop.ok) {
    const recoverKeys = [
      ...new Set([...stop.stopped, ...(stop.failedKey ? [stop.failedKey] : [])]),
    ];
    const restored = await restartOld(recoverKeys, plan.runner, id, root);
    const remaining = running.filter((key) => !recoverKeys.includes(key));
    const text = `❌ WeMind 源码更新失败：停止账号 ${stop.failedKey} 失败，未改动构建文件；已尝试恢复已停服务。`;
    notifyKeys([...new Set([...restored.healthy, ...remaining])], text, id, root);
    setStatus("failed", text, {
      errors: [...restored.errors, `停止 ${stop.failedKey} 失败：${stop.msg}`],
      rolledBack: true,
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }
  await sleep(400);

  setStatus("swapping", "正在替换构建产物", { details: { stopped: stop.stopped } });
  try {
    swapRebuildPackages(plan.packages ?? []);
  } catch (error) {
    const swapErr = `替换构建产物失败：${(error as Error).message}`;
    const restoreErrors = restoreRebuildPackages(plan.packages ?? []);
    const rollbackOk = restoreErrors.length === 0;
    const restored = rollbackOk
      ? await restartOld(stop.stopped, plan.runner, id, root)
      : { healthy: [], errors: [] };
    const text = rollbackOk
      ? `❌ WeMind 源码更新失败：替换文件失败，已恢复旧版本并重启服务。详见 wemind update-status。`
      : `❌ WeMind 源码更新失败：替换文件失败且旧版本回滚不完整，未启动账号（避免运行混合代码）。详见 wemind update-status。`;
    notifyKeys(restored.healthy, text, id, root);
    setStatus("failed", text, {
      errors: [swapErr, ...restoreErrors, ...restored.errors],
      rolledBack: rollbackOk,
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }

  if (!plan.restart) {
    const text = "源码重建完成（已按 --no-restart 不启动账号）。";
    setStatus("success", text);
    return;
  }

  setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号`, {
    details: { stopped: stop.stopped },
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
  );
  if (start.ok) {
    const text =
      stop.stopped.length > 0
        ? `✅ WeMind 源码更新完成，服务已恢复（重启 ${stop.stopped.length} 个账号）。`
        : "✅ WeMind 源码更新完成（当前没有运行中的账号）。";
    notifyKeys(start.started, text, id, root);
    setStatus("success", text, {
      details: { stopped: stop.stopped, started: start.started },
    });
    return;
  }

  // 新版本启动/校验失败：先停掉本次拉起的进程，再回滚旧版本并恢复服务。
  const attempted = [...start.started, ...(start.failedKey ? [start.failedKey] : [])];
  const stopNew = stopStarted(attempted, id, root);
  if (!stopNew.ok) {
    const text = `❌ WeMind 源码更新失败：新版本启动校验未通过，且无法停清新进程，未回滚文件（避免运行代码与文件不一致）。详见 wemind update-status。`;
    notifyKeys(start.started, text, id, root);
    setStatus("failed", text, {
      errors: [...start.errors, ...stopNew.errors],
      details: { stopped: stop.stopped, started: start.started },
    });
    return;
  }

  const restoreErrors = restoreRebuildPackages(plan.packages ?? []);
  if (restoreErrors.length) {
    const text = `❌ WeMind 源码更新失败，且旧版本文件回滚不完整；未启动账号（避免运行混合代码）。详见 wemind update-status。`;
    setStatus("failed", text, {
      errors: [...start.errors, ...restoreErrors],
      rolledBack: false,
      details: { stopped: stop.stopped, restored: [] },
    });
    return;
  }

  const restored = await restartOld(stop.stopped, plan.runner, id, root);
  const detail = start.errors[0] ?? "启动校验未通过";
  const text =
    restored.errors.length === 0
      ? `❌ WeMind 源码更新失败：新版本启动校验未通过（${detail}），已回滚旧版本并恢复 ${restored.healthy.length} 个账号。详见 wemind update-status。`
      : `⚠️ WeMind 源码更新失败且旧版本恢复不完整：${restored.errors[0]}。详见 wemind update-status。`;
  notifyKeys(restored.healthy, text, id, root);
  setStatus("failed", text, {
    errors: [...start.errors, ...restored.errors],
    rolledBack: true,
    details: { stopped: stop.stopped, restored: restored.healthy },
  });
}

async function runUpgrade(
  plan: ApplyPlan,
  id: string,
  root: string,
  setStatus: SetStatus,
): Promise<void> {
  const npmPlan = plan.npm;
  if (!npmPlan) {
    setStatus("failed", "升级计划缺少 npm 信息");
    return;
  }
  const active = activeTaskCount();
  if (active > 0 && !plan.force) {
    const running = runningKeys();
    const text = `❌ WeMind 升级未执行：还有 ${active} 个未完成任务。服务未中断；等任务结束或加 --yes 重试。`;
    notifyKeys(running, text, id, root);
    setStatus("failed", text, { errors: [`仍有 ${active} 个未完成任务`] });
    return;
  }

  const npmPrefix = npmPlan.prefix ?? npmPrefixFromRoot(npmPlan.root);
  const running = runningKeys();
  setStatus("stopping", `准备升级，将停止 ${running.length} 个运行中的账号`, {
    details: { running, stopped: [] },
  });
  const stop = stopKeys(running, id, root, (stopped) => {
    setStatus("stopping", `正在停止账号（已停 ${stopped.length}/${running.length}）`, {
      details: { stopped },
    });
  });
  if (!stop.ok) {
    const recoverKeys = [
      ...new Set([...stop.stopped, ...(stop.failedKey ? [stop.failedKey] : [])]),
    ];
    const restored = await restartOld(recoverKeys, plan.runner, id, root);
    const remaining = running.filter((key) => !recoverKeys.includes(key));
    const text = `❌ WeMind 升级失败：停止账号 ${stop.failedKey} 失败，未安装新版本；已尝试恢复已停服务。`;
    notifyKeys([...new Set([...restored.healthy, ...remaining])], text, id, root);
    setStatus("failed", text, {
      errors: [...restored.errors, `停止 ${stop.failedKey} 失败：${stop.msg}`],
      rolledBack: true,
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }

  setStatus("installing", `正在安装 @wemind/cli@${npmPlan.tag}`, {
    details: { stopped: stop.stopped },
  });
  const install = runNpm(["install", "-g", `@wemind/cli@${npmPlan.tag}`], id, root, npmPrefix);
  if (!install.ok) {
    // npm 失败：确认旧版本文件仍在；若被破坏则重装旧版本。
    const oldIntact = verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion);
    const recoverErrors: string[] = [];
    if (!oldIntact.ok) {
      appendApplyLog(id, `旧版本文件可能受损（${oldIntact.out}），尝试重装旧版本`, root);
      const reinstall = runNpm(
        ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      const verified = reinstall.ok
        ? verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion)
        : reinstall;
      if (!verified.ok) recoverErrors.push(`重装旧版本失败：${verified.out}`);
    }
    const restored = plan.restart
      ? await restartOld(stop.stopped, plan.runner, id, root)
      : { healthy: [], errors: [] };
    const text =
      restored.errors.length || recoverErrors.length
        ? `⚠️ WeMind 升级失败且旧版本恢复不完整。详见 wemind update-status。`
        : `❌ WeMind 升级失败：npm 安装失败，旧版本已保留${plan.restart ? "并恢复服务" : ""}。详见 wemind update-status。`;
    notifyKeys(restored.healthy, text, id, root);
    setStatus("failed", text, {
      errors: [
        `npm install 失败：${install.out.slice(-1000)}`,
        ...recoverErrors,
        ...restored.errors,
      ],
      rolledBack: true,
      details: { stopped: stop.stopped, restored: restored.healthy },
    });
    return;
  }

  const warnings: string[] = [];
  if (npmPlan.tui) {
    const tuiInstall = runNpm(["install", "-g", `@wemind/tui@${npmPlan.tag}`], id, root, npmPrefix);
    if (!tuiInstall.ok) {
      warnings.push("TUI 升级失败（不影响 CLI）");
      appendApplyLog(id, "TUI 升级失败（不影响 CLI）", root);
    }
  }

  const verifyNew = verifyCli(plan.cliPath, npmPlan.root, npmPlan.targetVersion);
  if (!verifyNew.ok) {
    const rollbackErrors: string[] = [];
    const reinstallOld = runNpm(
      ["install", "-g", `@wemind/cli@${npmPlan.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    const oldOk = reinstallOld.ok && verifyCli(plan.cliPath, npmPlan.root, npmPlan.oldVersion).ok;
    if (!oldOk)
      rollbackErrors.push(`回滚到 ${npmPlan.oldVersion} 失败：${reinstallOld.out.slice(-500)}`);
    if (npmPlan.tui) {
      const tuiRollback = runNpm(
        ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
        id,
        root,
        npmPrefix,
      );
      if (!tuiRollback.ok) warnings.push("TUI 回滚失败（不影响 CLI）");
    }
    const restored =
      oldOk && plan.restart
        ? await restartOld(stop.stopped, plan.runner, id, root)
        : { healthy: [], errors: [] };
    const text =
      rollbackErrors.length || restored.errors.length
        ? `❌ WeMind 升级失败，新版本校验未通过且回滚不完整。详见 wemind update-status。`
        : `❌ WeMind 升级失败：新版本校验未通过，已回滚并恢复旧版本${plan.restart ? "服务" : ""}。详见 wemind update-status。`;
    notifyKeys(restored.healthy, text, id, root);
    setStatus("failed", text, {
      errors: [`新版本校验失败：${verifyNew.out}`, ...rollbackErrors, ...restored.errors],
      rolledBack: rollbackErrors.length === 0,
      details: { stopped: stop.stopped, restored: restored.healthy, warnings },
    });
    return;
  }

  const newVersion = installedCliVersion(npmPlan.root) ?? npmPlan.targetVersion ?? "新版本";
  if (!plan.restart) {
    const text = `升级完成（CLI ${newVersion}）；按 --no-restart 未启动之前运行的账号。`;
    setStatus("success", text, { details: { stopped: stop.stopped, warnings } });
    return;
  }

  setStatus("starting", `正在启动并校验 ${stop.stopped.length} 个账号（CLI ${newVersion}）`, {
    details: { stopped: stop.stopped },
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
  );
  if (start.ok) {
    const text =
      stop.stopped.length > 0
        ? `✅ WeMind 已升级到 v${newVersion}，服务已恢复（重启 ${stop.stopped.length} 个账号）。`
        : `✅ WeMind 已升级到 v${newVersion}（当前没有运行中的账号）。`;
    notifyKeys(start.started, text, id, root);
    setStatus("success", text, {
      details: { stopped: stop.stopped, started: start.started, warnings },
    });
    return;
  }

  const attempted = [...start.started, ...(start.failedKey ? [start.failedKey] : [])];
  const stopNew = stopStarted(attempted, id, root);
  if (!stopNew.ok) {
    const text = `❌ WeMind 升级后启动校验失败，且无法停清新进程，未回滚 CLI（避免运行代码与文件不一致）。详见 wemind update-status。`;
    notifyKeys(start.started, text, id, root);
    setStatus("failed", text, {
      errors: [...start.errors, ...stopNew.errors],
      details: { stopped: stop.stopped, started: start.started, warnings },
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
  if (!verifyOld.ok) rollbackErrors.push(`回滚旧版本失败：${verifyOld.out}`);
  if (npmPlan.tui) {
    const tuiRollback = runNpm(
      ["install", "-g", `@wemind/tui@${npmPlan.tui.oldVersion}`],
      id,
      root,
      npmPrefix,
    );
    if (!tuiRollback.ok) warnings.push("TUI 回滚失败（不影响 CLI）");
  }
  const restored = verifyOld.ok
    ? await restartOld(stop.stopped, plan.runner, id, root)
    : { healthy: [], errors: [] };
  const detail = start.errors[0] ?? "启动校验未通过";
  const text =
    restored.errors.length || rollbackErrors.length
      ? `⚠️ WeMind 升级到 v${newVersion} 失败，且旧版本恢复不完整。详见 wemind update-status。`
      : `❌ WeMind 升级到 v${newVersion} 后启动校验未通过（${detail}），已回滚到 v${npmPlan.oldVersion} 并恢复服务。详见 wemind update-status。`;
  notifyKeys(restored.healthy, text, id, root);
  setStatus("failed", text, {
    errors: [...start.errors, ...rollbackErrors, ...restored.errors],
    rolledBack: rollbackErrors.length === 0,
    details: { stopped: stop.stopped, restored: restored.healthy, warnings },
  });
}

type SetStatus = (
  state: ApplyStatus["state"],
  message: string,
  extra?: Partial<Pick<ApplyStatus, "errors" | "rolledBack" | "details" | "finishedAt">>,
) => void;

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
 */
async function recoverInterrupted(
  plan: ApplyPlan,
  status: ApplyStatus,
  root: string,
): Promise<RecoveryResult> {
  const id = plan.id;
  const stopped = stringList(status.details?.stopped);
  const originalRunning = stringList(status.details?.running);
  const oldKeys = [...new Set([...stopped, ...originalRunning])];
  const started = stringList(status.details?.started);
  const errors: string[] = [];
  if (status.state === "waiting" || status.state === "scheduled" || status.state === "building") {
    return { errors, restored: [], notify: [] };
  }

  if (plan.kind === "rebuild") {
    if (status.state === "starting") {
      const newKeys = [...new Set([...started, ...oldKeys])];
      const stopNew = stopStarted(newKeys, id, root);
      if (!stopNew.ok) {
        errors.push(...stopNew.errors);
        return { errors, restored: [], notify: [] };
      }
    }
    if (status.state === "swapping" || status.state === "starting") {
      const restoreErrors = restoreRebuildPackages(plan.packages ?? []);
      if (restoreErrors.length) {
        errors.push(...restoreErrors);
        return { errors, restored: [], notify: [] };
      }
    }
    const restored = await restartOld(oldKeys, plan.runner, id, root);
    errors.push(...restored.errors);
    return { errors, restored: restored.healthy, notify: restored.healthy };
  }

  // upgrade
  const npmPlan = plan.npm;
  if (!npmPlan) {
    errors.push("升级计划缺少 npm 信息，无法自动回滚");
    return { errors, restored: [], notify: [] };
  }
  const npmPrefix = npmPlan.prefix ?? npmPrefixFromRoot(npmPlan.root);
  {
    if (status.state === "starting") {
      const newKeys = [...new Set([...started, ...oldKeys])];
      const stopNew = stopStarted(newKeys, id, root);
      if (!stopNew.ok) {
        errors.push(...stopNew.errors);
        return { errors, restored: [], notify: [] };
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
          : reinstall;
        if (!verified.ok) {
          errors.push(`回滚旧版本 CLI 失败：${verified.out}`);
          return { errors, restored: [], notify: [] };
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
    return { errors, restored: restored.healthy, notify: restored.healthy };
  }
}

export async function recoverStaleApply(root: string = WEMIND_ROOT): Promise<string | null> {
  const lock = readApplyLock(root);
  if (!lock) return null;
  if (isPidAlive(lock.pid)) return null;
  const initialStatus = readApplyStatus(lock.id, root);
  if (
    !initialStatus ||
    initialStatus.finishedAt ||
    initialStatus.state === "success" ||
    initialStatus.state === "failed"
  ) {
    releaseApplyLock(lock.id, root);
    return `已清理上次更新 ${lock.id} 遗留的锁（未执行服务改动）。`;
  }
  if (
    (initialStatus.state === "scheduled" || initialStatus.state === "building") &&
    Date.now() - initialStatus.updatedAt < 60_000
  ) {
    return null; // 正常调度交接的短暂窗口
  }
  if (!tryClaimRunner(lock.id, root, process.pid)) return null;
  try {
    // 拿到认领后再读一次，避免与刚启动的编排器/其它恢复进程并发。
    const liveLock = readApplyLock(root);
    if (!liveLock || liveLock.id !== lock.id || isPidAlive(liveLock.pid)) return null;
    const status = readApplyStatus(lock.id, root);
    const plan = readApplyPlan(lock.id, root);
    if (!status || status.finishedAt || status.state === "success" || status.state === "failed") {
      releaseApplyLock(lock.id, root);
      return `已清理上次更新 ${lock.id} 遗留的锁。`;
    }
    if (!plan) {
      const now = Date.now();
      writeApplyStatus(
        {
          ...status,
          state: "failed",
          message: "上次更新中断，且计划文件已丢失，无法自动回滚。",
          updatedAt: now,
          finishedAt: now,
          errors: [...status.errors, "计划文件丢失"],
        },
        root,
      );
      releaseApplyLock(lock.id, root);
      return "上次更新中断，且计划文件已丢失，无法自动回滚。";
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
        },
        root,
      );
      notifyKeys(runningKeys(), text, lock.id, root);
      releaseApplyLock(lock.id, root);
      return text;
    }
    let rec: RecoveryResult;
    try {
      rec = await recoverInterrupted(plan, status, root);
    } catch (error) {
      rec = { errors: [(error as Error).message], restored: [], notify: [] };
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
        errors: [...status.errors, text, ...rec.errors],
        rolledBack: ok,
        details: { ...status.details, restored: rec.restored },
      },
      root,
    );
    appendApplyLog(lock.id, text, root);
    notifyKeys(rec.notify, text, lock.id, root);
    releaseApplyLock(lock.id, root);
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
  let plan: ApplyPlan | null = null;
  try {
    plan = readApplyPlan(id, root);
  } catch {
    return { ok: false };
  }
  if (!plan) return { ok: false };
  const existingStatus = readApplyStatus(id, root);
  if (
    existingStatus?.finishedAt ||
    existingStatus?.state === "success" ||
    existingStatus?.state === "failed"
  ) {
    return { ok: existingStatus.state === "success", status: existingStatus };
  }
  if (!tryClaimRunner(id, root, process.pid)) {
    appendApplyLog(id, `另一个编排进程已认领 ${id}，本进程退出`, root);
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
  let signalRecovering = false;
  const cleanup = (): void => {
    releaseRunnerClaim(id, root);
    if (adopted) releaseApplyLock(id, root);
  };
  let onSignal: (() => void) | null = null;
  try {
    try {
      adoptApplyLock(id, plan.kind, root);
      adopted = true;
    } catch (error) {
      appendApplyLog(id, `接管锁失败：${(error as Error).message}`, root);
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

    if (existingStatus && existingStatus.state !== "scheduled") {
      // 重复触发/上次中断：保留的 waiting/stopping/... 状态说明旧编排进程已退出，先恢复再失败结束。
      const rec = await recoverInterrupted(plan, existingStatus, root);
      const ok = rec.errors.length === 0;
      const text = ok
        ? "上次更新中断，已恢复旧版本并结束本次重复触发。"
        : `上次更新中断，自动恢复不完整：${rec.errors[0]}`;
      status = {
        ...existingStatus,
        state: "failed",
        message: text,
        updatedAt: Date.now(),
        finishedAt: Date.now(),
        errors: [...existingStatus.errors, text, ...rec.errors],
        rolledBack: ok,
        details: { ...existingStatus.details, restored: rec.restored },
      };
      writeApplyStatus(status, root);
      appendApplyLog(id, text, root);
      notifyKeys(rec.notify, text, id, root);
      process.exitCode = 1;
      return { ok: false, status };
    }

    onSignal = () => {
      if (signalRecovering || !adopted) return;
      signalRecovering = true;
      const current = status;
      void (async () => {
        appendApplyLog(id, `收到中断信号，开始恢复当前阶段（${current.state}）`, root);
        let rec: RecoveryResult;
        try {
          rec = await recoverInterrupted(plan!, current, root);
        } catch (error) {
          rec = { errors: [(error as Error).message], restored: [], notify: [] };
        }
        const now = Date.now();
        const ok = rec.errors.length === 0;
        const text = ok
          ? "更新收到中断信号，已恢复旧版本并重启服务。"
          : `更新收到中断信号，自动恢复不完整：${rec.errors[0]}`;
        const finalStatus: ApplyStatus = {
          ...current,
          state: "failed",
          message: text,
          updatedAt: now,
          finishedAt: now,
          errors: [...current.errors, text, ...rec.errors],
          rolledBack: ok,
          details: { ...current.details, restored: rec.restored },
        };
        try {
          writeApplyStatus(finalStatus, root);
          appendApplyLog(id, text, root);
          notifyKeys(rec.notify, text, id, root);
        } finally {
          cleanup();
          process.exit(1);
        }
      })();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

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
    if (delayMs > 0) await sleep(delayMs);

    const setWithFinish = (
      state: ApplyStatus["state"],
      message: string,
      extra?: Partial<Pick<ApplyStatus, "errors" | "rolledBack" | "details">>,
    ): void => {
      setStatus(state, message, {
        ...extra,
        ...(state === "success" || state === "failed" ? { finishedAt: Date.now() } : {}),
      });
    };

    if (plan.kind === "rebuild") await runRebuild(plan, id, root, setWithFinish);
    else await runUpgrade(plan, id, root, setWithFinish);

    process.exitCode = status.state === "success" ? 0 : 1;
    return { ok: status.state === "success", status };
  } catch (error) {
    const message = `编排器异常终止：${(error as Error).message}`;
    appendApplyLog(id, message, root);
    let rec: RecoveryResult = { errors: [], restored: [], notify: [] };
    if (adopted) {
      try {
        rec = await recoverInterrupted(plan, status, root);
      } catch (recoverError) {
        rec = { errors: [(recoverError as Error).message], restored: [], notify: [] };
      }
    }
    const ok = rec.errors.length === 0;
    const text = ok
      ? `${message}；已自动回滚旧版本并尝试恢复服务。详见 wemind update-status。`
      : `${message}；自动恢复不完整：${rec.errors[0]}。详见 wemind update-status。`;
    status = {
      ...status,
      state: "failed",
      message: text,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
      errors: [...status.errors, message, ...rec.errors],
      rolledBack: ok,
      details: { ...status.details, restored: rec.restored },
    };
    try {
      writeApplyStatus(status, root);
      appendApplyLog(id, text, root);
      notifyKeys(rec.notify, text, id, root);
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
    cleanup();
  }
}

export function isApplyRunning(root: string = WEMIND_ROOT): boolean {
  const lock = readApplyLock(root);
  return Boolean(lock && applyLockIsActive(root) && fs.existsSync(applyDir(lock.id, root)));
}
