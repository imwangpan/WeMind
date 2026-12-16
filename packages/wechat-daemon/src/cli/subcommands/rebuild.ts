import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { listAccounts, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import {
  checkActiveApplyTasks,
  detectCurrentApplyTask,
  type ApplyTaskIdentity,
} from "../apply-tasks.js";
import { existingDaemon } from "../process-lifecycle.js";
import { scheduleApply } from "../apply-scheduler.js";
import { resolveCliEntryPath } from "../../shared/cli-entry.js";
import { stableExecPath } from "../../shared/launcher-env.js";
import { recoverStaleApply } from "../apply-orchestrator.js";
import {
  acquireApplyLock,
  appendApplyLog,
  applyDir,
  applyLockIsActive,
  formatApplyStatus,
  newApplyId,
  pruneApplyDirs,
  readApplyLock,
  releaseApplyLock,
  writeApplyPlan,
  writeApplyStatus,
  type ApplyPackage,
  type ApplyPlan,
  type ApplyStatus,
} from "../apply-plan.js";

const USAGE = `用法: wemind rebuild [--force] [--delay <秒>] [--runner builtin|pm2] [--no-restart] [--dry-run]

源码仓库内使用：先把当前源码安全构建到隔离目录，再交给独立后台进程在延迟后替换 dist 并重启服务。
  --force / --yes    执行时仍有未完成任务也继续（默认等它们完成，到点仍在跑就取消失败、不动服务）
  --delay <秒>       构建完成后等待多少秒再开始替换（默认 30 秒，给 Agent 发完回复/收尾的时间）
  --runner <builtin|pm2>  重启时使用的 runner（默认沿用 WEMIND_RUNNER）
  --no-restart       替换后不启动之前运行的账号
  --dry-run          只显示仓库/受影响账号/未完成任务，不构建、不排期`;

export type RebuildOptions = {
  force: boolean;
  restart: boolean;
  delaySec: number;
  runner?: "builtin" | "pm2";
  dryRun: boolean;
};

export function parseRebuildArgs(rest: string[]): RebuildOptions {
  const opts: RebuildOptions = { force: false, restart: true, delaySec: 30, dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") throw new Error(USAGE);
    if (arg === "--force" || arg === "--yes" || arg === "-y") opts.force = true;
    else if (arg === "--no-restart") opts.restart = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--delay" || arg.startsWith("--delay=")) {
      const raw = arg.startsWith("--delay=") ? arg.slice("--delay=".length) : rest[++i];
      if (raw === undefined || !/^\d+$/.test(raw.trim()))
        throw new Error("--delay 需要 0~3600 的整数秒数");
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 3600) throw new Error("--delay 需要 0~3600 的秒数");
      opts.delaySec = Math.floor(n);
    } else if (arg === "--runner") {
      const value = rest[++i];
      if (value !== "builtin" && value !== "pm2") throw new Error("--runner 只支持 builtin 或 pm2");
      opts.runner = value;
    } else if (arg.startsWith("--runner=")) {
      const value = arg.slice("--runner=".length);
      if (value !== "builtin" && value !== "pm2") throw new Error("--runner 只支持 builtin 或 pm2");
      opts.runner = value;
    } else throw new Error(`不认识的参数：${arg}\n${USAGE}`);
  }
  return opts;
}

function isRepoRoot(dir: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as {
      workspaces?: string[];
    };
    return (
      Array.isArray(pkg.workspaces) &&
      pkg.workspaces.includes("packages/wechat-daemon") &&
      fs.existsSync(path.join(dir, "scripts", "build.mjs"))
    );
  } catch {
    return false;
  }
}

/** 从 cwd 与当前 CLI 文件位置向上找源码仓库根；全局 npm 安装找不到。 */
export function findRepoRoot(
  cwd: string = process.cwd(),
  cliPath: string = process.argv[1] ?? "",
): string | null {
  const starts = new Set<string>();
  const add = (p: string): void => {
    if (p) starts.add(path.resolve(p));
  };
  const envRoot = process.env.WEMIND_REPO_ROOT?.trim();
  if (envRoot) add(envRoot);
  add(cwd);
  try {
    add(path.dirname(fs.realpathSync(cliPath)));
  } catch {
    if (cliPath) add(path.dirname(path.resolve(cliPath)));
  }
  for (const start of starts) {
    let dir = start;
    for (let i = 0; i < 12; i += 1) {
      if (isRepoRoot(dir)) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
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

function activeTaskSummary(exclude?: ApplyTaskIdentity): { count: number; errors: string[] } {
  return checkActiveApplyTasks(exclude);
}

function effectiveRunner(runner?: "builtin" | "pm2"): "builtin" | "pm2" {
  if (runner) return runner;
  return (process.env.WEMIND_RUNNER ?? "").trim().toLowerCase() === "pm2" ? "pm2" : "builtin";
}

function buildPackages(repoRoot: string): ApplyPackage[] {
  const packages: ApplyPackage[] = [];
  for (const [name, dirName] of [
    ["wechat-daemon", "wechat-daemon"],
    ["wechat-mcp", "wechat-mcp"],
  ] as const) {
    const dir = path.join(repoRoot, "packages", dirName);
    if (!fs.existsSync(path.join(dir, "package.json"))) continue;
    packages.push({
      name,
      dir,
      distDir: path.join(dir, "dist"),
      stagedDir: path.join(dir, ".dist.next"),
      backupDir: path.join(dir, ".dist.prev"),
      hadDist: fs.existsSync(path.join(dir, "dist")),
    });
  }
  return packages;
}

function failBuild(id: string, root: string, message: string, errors: string[]): string {
  const now = Date.now();
  const status: ApplyStatus = {
    id,
    kind: "rebuild",
    state: "failed",
    createdAt: now,
    updatedAt: now,
    finishedAt: now,
    message,
    errors,
  };
  try {
    writeApplyStatus(status, root);
  } catch {
    /* 保留原始错误 */
  }
  appendApplyLog(id, `${message}${errors.length ? `：${errors.join(" | ")}` : ""}`, root);
  releaseApplyLock(id, root);
  return message;
}

export async function cmdRebuild(rest: string[]): Promise<string> {
  if (rest.includes("--help") || rest.includes("-h")) return USAGE;
  const opts = parseRebuildArgs(rest);
  const root = WEMIND_ROOT;
  const repoRoot = findRepoRoot();
  if (!repoRoot) {
    throw new Error(
      "wemind rebuild 只能在 WeMind 源码仓库内运行（找不到 scripts/build.mjs 与 workspaces 根目录）。" +
        "npm 全局安装版请用 wemind upgrade --tag <tag>；或设置 WEMIND_REPO_ROOT 指向源码仓库。",
    );
  }
  const excludeTask = detectCurrentApplyTask();
  let running = runningKeys();
  let taskCheck = activeTaskSummary(excludeTask);
  let active = taskCheck.count;
  const packages = buildPackages(repoRoot);

  if (opts.dryRun) {
    return [
      `源码仓库：${repoRoot}`,
      `将构建包：${packages.map((p) => p.name).join(", ")}`,
      `运行中的账号：${running.length ? running.join(", ") : "无"}`,
      `未完成任务：${active}${taskCheck.errors.length ? `（读取任务失败 ${taskCheck.errors.length} 个账号，执行时将默认阻断，除非 --force）` : ""}`,
      `构建完成后延迟：${opts.delaySec} 秒再替换`,
      opts.restart ? "替换后重启之前运行的账号" : "替换后不启动账号",
      "（dry-run，未构建、未排期）",
    ].join("\n");
  }

  const recovered = await recoverStaleApply(root);
  if (recovered) {
    process.stderr.write(`${recovered}\n`);
    running = runningKeys();
    taskCheck = activeTaskSummary(excludeTask);
    active = taskCheck.count;
  }

  if (applyLockIsActive(root)) {
    const lock = readApplyLock(root);
    throw new Error(
      `另一个更新正在执行（${lock?.kind ?? "未知"}，pid ${lock?.pid ?? "?"}）。等它结束，或运行 wemind update-status 查看。`,
    );
  }

  const id = newApplyId("rebuild");
  const createdAt = Date.now();
  acquireApplyLock("rebuild", id, root);
  try {
    const dir = applyDir(id, root);
    fs.mkdirSync(dir, { recursive: true });
    writeApplyStatus(
      {
        id,
        kind: "rebuild",
        state: "building",
        createdAt,
        updatedAt: createdAt,
        message: "正在隔离目录构建新代码（服务未改动）",
        errors: [],
      },
      root,
    );
    appendApplyLog(id, `开始构建：repo=${repoRoot} out=.dist.next`, root);

    // 清掉上次残留的隔离产物，避免构建失败后误用旧 staging。
    for (const pkg of packages) {
      try {
        fs.rmSync(pkg.stagedDir, { recursive: true, force: true });
      } catch (error) {
        const msg = failBuild(id, root, `清理旧隔离产物失败：${(error as Error).message}`, [
          (error as Error).message,
        ]);
        throw new Error(msg);
      }
    }

    const build = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "build.mjs")], {
      cwd: repoRoot,
      env: { ...process.env, WEMIND_TSDOWN_OUT_DIR: ".dist.next" },
      encoding: "utf8",
      timeout: 10 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    const buildOut = `${build.stdout ?? ""}${build.stderr ?? ""}`.trim();
    if (buildOut) appendApplyLog(id, buildOut.slice(-8000), root);
    if (build.error || build.status !== 0) {
      const tail = buildOut
        ? buildOut.split(/\r?\n/).slice(-20).join("\n")
        : (build.error?.message ?? "构建无输出");
      const msg = failBuild(id, root, "构建失败（正在运行的服务未改动）", [tail]);
      throw new Error(`${msg}\n${tail}`);
    }

    for (const pkg of packages) {
      const entry = pkg.name === "wechat-daemon" ? "cli.js" : "index.js";
      if (!fs.existsSync(path.join(pkg.stagedDir, entry))) {
        const msg = failBuild(
          id,
          root,
          `构建产物缺失：${path.join(pkg.stagedDir, entry)}（服务未改动）`,
          [`缺少 ${entry}`],
        );
        throw new Error(msg);
      }
      pkg.hadDist = fs.existsSync(pkg.distDir);
    }

    const plan: ApplyPlan = {
      version: 1,
      id,
      kind: "rebuild",
      createdAt,
      delaySec: opts.delaySec,
      force: opts.force,
      runner: effectiveRunner(opts.runner),
      nodePath: stableExecPath(process.execPath),
      cliPath: resolveCliEntryPath(path.resolve(process.argv[1] ?? path.join(root, "cli.js"))),
      restart: opts.restart,
      runningHint: running,
      ...(excludeTask ? { excludeTask } : {}),
      packages,
    };
    writeApplyPlan(plan, root);
    writeApplyStatus(
      {
        id,
        kind: "rebuild",
        state: "scheduled",
        createdAt,
        updatedAt: Date.now(),
        message: `已排期：构建完成，约 ${opts.delaySec} 秒后替换并校验服务`,
        errors: [],
      },
      root,
    );

    const scheduled = scheduleApply(
      plan,
      { nodePath: plan.nodePath, cliPath: plan.cliPath, root, cwd: repoRoot },
      { root },
    );
    if (!scheduled.ok) {
      const msg = failBuild(id, root, `排期失败（服务未改动）：${scheduled.msg}`, [scheduled.msg]);
      throw new Error(msg);
    }

    pruneApplyDirs(root, id);
    appendApplyLog(id, `排期成功：${scheduled.msg}`, root);
    return [
      `已构建完成并排期（${id}）。`,
      `约 ${opts.delaySec} 秒后自动替换并重启：${running.length ? running.join(", ") : "当前无运行中账号"}。`,
      "此命令没有停止任何服务；现在可以先把回复发完。",
      active > 0 && !opts.force
        ? `注意还有 ${active} 个未完成任务：到点时仍未结束会自动取消（不打断它们）；确定继续可加 --force。`
        : taskCheck.errors.length > 0 && !opts.force
          ? `注意有 ${taskCheck.errors.length} 个账号任务状态读取失败：到点时无法确认是否有未完成任务，默认会取消；确定继续可加 --force。`
          : "",
      `查看进度：wemind update-status`,
      `日志：${path.join(dir, "apply.log")}`,
      scheduled.warning ? `警告：${scheduled.warning}` : "",
      formatApplyStatus(root),
    ]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    // 已排期后的错误不会走到这里；这里只兜底构建/排期前失败，确保不悬挂锁。
    const lock = readApplyLock(root);
    if (lock && lock.id === id) {
      try {
        const existing = JSON.parse(
          fs.readFileSync(path.join(applyDir(id, root), "status.json"), "utf8"),
        ) as ApplyStatus;
        if (existing.state !== "failed") {
          failBuild(id, root, (error as Error).message, [(error as Error).message]);
        } else {
          releaseApplyLock(id, root);
        }
      } catch {
        releaseApplyLock(id, root);
      }
    }
    throw error;
  }
}
