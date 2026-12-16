import fs from "node:fs";
import path from "node:path";

import { listAccounts, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import { spawnAgent } from "../../shared/process/spawn-agent.js";
import { stableExecPath } from "../../shared/launcher-env.js";
import { npmGlobalRoot, npmViewVersion, readInstalled } from "../../tui/install.js";
import { daemonAlive } from "../cli-context.js";
import {
  checkActiveApplyTasks,
  detectCurrentApplyTask,
  type ApplyTaskIdentity,
} from "../apply-tasks.js";
import { scheduleApply } from "../apply-scheduler.js";
import { recoverStaleApply } from "../apply-orchestrator.js";
import {
  acquireApplyLock,
  appendApplyLog,
  applyDir,
  applyLockIsActive,
  formatApplyStatus,
  newApplyId,
  npmPrefixFromRoot,
  pruneApplyDirs,
  readApplyLock,
  releaseApplyLock,
  writeApplyPlan,
  writeApplyStatus,
  type ApplyPlan,
  type ApplyStatus,
} from "../apply-plan.js";

const USAGE = `用法:
  wemind upgrade [--tag latest|beta] [--force|--yes] [--delay <秒>] [--no-restart] [--dry-run] [--runner builtin|pm2]
                                     升级全局 CLI（以及已安装的 TUI）
  --tag <tag>                        npm dist-tag（默认 latest）
  --force / --yes                    执行时仍有未完成任务也继续（默认到点若仍未完成任务就取消失败、不动服务）
  --delay <秒>                       排期后延迟多少秒执行（默认 30 秒，给当前回复/收尾留时间）
  --no-restart                       升级后不重启之前运行的 daemon
  --dry-run                          只显示计划，不停止/安装/排期
  --runner <builtin|pm2>             重启时使用的 runner（默认沿用 WEMIND_RUNNER）`;

export type UpgradeOptions = {
  tag: string;
  yes: boolean;
  restart: boolean;
  dryRun: boolean;
  delaySec: number;
  runner?: "builtin" | "pm2";
};

export function parseUpgradeArgs(rest: string[]): UpgradeOptions {
  const opts: UpgradeOptions = {
    tag: "latest",
    yes: false,
    restart: true,
    dryRun: false,
    delaySec: 30,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--yes" || arg === "-y" || arg === "--force") opts.yes = true;
    else if (arg === "--no-restart") opts.restart = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--tag" || arg.startsWith("--tag=")) {
      const raw = arg.startsWith("--tag=") ? arg.slice("--tag=".length) : rest[++i];
      if (raw === undefined || !raw.trim() || raw.startsWith("--"))
        throw new Error("--tag 缺少参数值");
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw)) throw new Error(`--tag 不合法：${raw}`);
      opts.tag = raw;
    } else if (arg === "--runner" || arg.startsWith("--runner=")) {
      const value = arg.startsWith("--runner=") ? arg.slice("--runner=".length) : rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--runner 缺少参数值");
      if (value !== "builtin" && value !== "pm2") throw new Error("--runner 只支持 builtin 或 pm2");
      opts.runner = value;
    } else if (arg === "--delay" || arg.startsWith("--delay=")) {
      const raw = arg.startsWith("--delay=") ? arg.slice("--delay=".length) : rest[++i];
      if (raw === undefined || !/^\d+$/.test(raw.trim()))
        throw new Error("--delay 需要 0~3600 的整数秒数");
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 3600) throw new Error("--delay 需要 0~3600 的秒数");
      opts.delaySec = Math.floor(n);
    } else throw new Error(`不认识的参数：${arg}\n${USAGE}`);
  }
  return opts;
}

export async function isTuiRunning(): Promise<boolean> {
  const win = process.platform === "win32";
  const child = spawnAgent(
    {
      bin: win ? "tasklist" : "pgrep",
      args: win ? ["/FI", "IMAGENAME eq wemind-tui.exe"] : ["-f", "wemind-tui"],
      shell: false,
    },
    {},
  );
  let out = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
  // pgrep 不存在时 spawn 会 error；不监听会变成未捕获异常。
  child.on("error", () => undefined);
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  return win ? /wemind-tui\.exe/i.test(out) : Boolean(out.trim());
}

function runningAccounts(): string[] {
  return listAccounts()
    .map((account) => account.key)
    .filter((key) => daemonAlive(key));
}

function effectiveRunner(runner?: "builtin" | "pm2"): "builtin" | "pm2" {
  if (runner) return runner;
  return (process.env.WEMIND_RUNNER ?? "").trim().toLowerCase() === "pm2" ? "pm2" : "builtin";
}

function activeTaskSummary(exclude?: ApplyTaskIdentity): { count: number; errors: string[] } {
  return checkActiveApplyTasks(exclude);
}

function failUpgrade(id: string, root: string, message: string, errors: string[]): never {
  const now = Date.now();
  const status: ApplyStatus = {
    id,
    kind: "upgrade",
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
    /* ignore */
  }
  appendApplyLog(id, `${message}${errors.length ? `：${errors.join(" | ")}` : ""}`, root);
  releaseApplyLock(id, root);
  throw new Error(message);
}

export async function cmdUpgrade(rest: string[]): Promise<string> {
  if (rest.includes("--help") || rest.includes("-h")) return USAGE;
  const opts = parseUpgradeArgs(rest);
  const root = WEMIND_ROOT;
  const npmRoot = await npmGlobalRoot();
  const rawSelf = path.resolve(process.argv[1] ?? "");
  let self = rawSelf;
  try {
    self = fs.realpathSync(rawSelf);
  } catch {
    // 保留原始路径，下面的错误信息会告诉用户手动命令。
  }
  const cliDir = path.join(npmRoot, "@wemind", "cli");
  const rel = path.relative(cliDir, self);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `wemind upgrade 只支持全局安装。当前运行的是 ${self}；源码运行请用 wemind rebuild，或手动运行 npm install -g @wemind/cli@${opts.tag}。`,
    );
  }

  const tui = readInstalled(npmRoot);
  if (!opts.dryRun) {
    const recovered = await recoverStaleApply(root);
    if (recovered) process.stderr.write(`${recovered}\n`);
  }
  const excludeTask = detectCurrentApplyTask();
  const running = runningAccounts();
  const taskCheck = activeTaskSummary(excludeTask);
  const active = taskCheck.count;

  let targetCli = "";
  try {
    targetCli = await npmViewVersion("@wemind/cli", opts.tag);
  } catch {
    // 离线时仍允许升级，由 npm 自己报错并回滚。
  }
  const tuiUsable = tui && tui.binary ? tui : null;
  let targetTui = "";
  if (tuiUsable) {
    try {
      targetTui = await npmViewVersion("@wemind/tui", opts.tag);
    } catch {
      targetTui = "";
    }
  }

  if (opts.dryRun) {
    return [
      `当前 CLI：${CLI_VERSION}`,
      `目标 CLI：${targetCli || "（无法查询 registry）"}`,
      tuiUsable
        ? `已安装 TUI：${tuiUsable.version}；目标 ${targetTui || "（无法查询）"}`
        : "未安装 TUI，跳过",
      `运行中的账号：${running.length ? running.join(", ") : "无"}`,
      `未完成任务：${active}${taskCheck.errors.length ? `（读取任务失败 ${taskCheck.errors.length} 个账号，执行时将默认阻断，除非 --force）` : ""}`,
      `排期后延迟：${opts.delaySec} 秒`,
      opts.restart ? "升级后重启之前运行的账号" : "升级后不重启",
      "（dry-run，未停止服务、未安装、未排期）",
    ].join("\n");
  }

  if (targetCli && targetCli === CLI_VERSION && (!tuiUsable || targetTui === tuiUsable.version)) {
    return `已经是最新版本：CLI ${CLI_VERSION}${tuiUsable ? `，TUI ${tuiUsable.version}` : ""}。`;
  }

  if (tuiUsable && (await isTuiRunning())) {
    throw new Error("TUI 正在运行，请先退出 TUI 再升级（避免 Windows 占用可执行文件）。");
  }
  if (tui && !tuiUsable) {
    process.stderr.write("TUI 已安装但平台包缺失，跳过 TUI 升级。\n");
  }

  if (applyLockIsActive(root)) {
    const lock = readApplyLock(root);
    throw new Error(
      `另一个更新正在执行（${lock?.kind ?? "未知"}，pid ${lock?.pid ?? "?"}）。等它结束，或运行 wemind update-status 查看。`,
    );
  }

  const id = newApplyId("upgrade");
  const createdAt = Date.now();
  acquireApplyLock("upgrade", id, root);
  try {
    const dir = applyDir(id, root);
    fs.mkdirSync(dir, { recursive: true });
    const plan: ApplyPlan = {
      version: 1,
      id,
      kind: "upgrade",
      createdAt,
      delaySec: opts.delaySec,
      force: opts.yes,
      runner: effectiveRunner(opts.runner),
      nodePath: stableExecPath(process.execPath),
      cliPath: self,
      restart: opts.restart,
      runningHint: running,
      ...(excludeTask ? { excludeTask } : {}),
      npm: {
        root: npmRoot,
        prefix: npmPrefixFromRoot(npmRoot),
        tag: opts.tag,
        oldVersion: CLI_VERSION,
        ...(targetCli ? { targetVersion: targetCli } : {}),
        ...(tuiUsable
          ? {
              tui: {
                oldVersion: tuiUsable.version,
                ...(targetTui ? { targetVersion: targetTui } : {}),
              },
            }
          : {}),
      },
    };
    writeApplyPlan(plan, root);
    writeApplyStatus(
      {
        id,
        kind: "upgrade",
        state: "scheduled",
        createdAt,
        updatedAt: Date.now(),
        message: `已排期：约 ${opts.delaySec} 秒后升级 @wemind/cli@${opts.tag}`,
        errors: [],
      },
      root,
    );

    const scheduled = scheduleApply(
      plan,
      { nodePath: plan.nodePath, cliPath: plan.cliPath, root },
      { root },
    );
    if (!scheduled.ok) {
      failUpgrade(id, root, `排期失败（服务未改动）：${scheduled.msg}`, [scheduled.msg]);
    }
    pruneApplyDirs(root, id);
    appendApplyLog(
      id,
      `排期成功：${scheduled.msg}；running=[${running.join(",")}] activeTasks=${active}`,
      root,
    );
    return [
      `已排期升级（${id}）：@wemind/cli@${targetCli ?? opts.tag}${targetCli ? `（tag ${opts.tag}）` : `（tag ${opts.tag}，registry 查询失败，执行时按 tag 安装）`}。`,
      `约 ${opts.delaySec} 秒后执行：升级 CLI${tuiUsable ? " 与 TUI" : ""}，并重启${running.length ? ` ${running.join(", ")}` : "（无运行中账号）"}。`,
      "此命令没有停止任何服务；现在可以先把回复发完。",
      active > 0 && !opts.yes
        ? `注意还有 ${active} 个未完成任务：到点时仍未结束会自动取消（不打断它们）；确定继续可加 --force。`
        : taskCheck.errors.length > 0 && !opts.yes
          ? `注意有 ${taskCheck.errors.length} 个账号任务状态读取失败：到点时无法确认是否有未完成任务，默认会取消；确定继续可加 --force。`
          : "",
      "查看进度：wemind update-status",
      `日志：${path.join(dir, "apply.log")}`,
      scheduled.warning ? `警告：${scheduled.warning}` : "",
      formatApplyStatus(root),
    ]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    const lock = readApplyLock(root);
    if (lock && lock.id === id) releaseApplyLock(id, root);
    throw error;
  }
}

export { USAGE as UPGRADE_USAGE };
