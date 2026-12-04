import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { accountDir, listAccounts, WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import { spawnAgent } from "../../shared/process/spawn-agent.js";
import { loadTaskStore } from "../../tasks/task-store.js";
import {
  npmGlobalRoot,
  npmViewVersion,
  readInstalled,
  type TuiInstallation,
} from "../../tui/install.js";
import { daemonAlive } from "../cli-context.js";
import { startDaemon, stopDaemon } from "../process-lifecycle.js";

const USAGE = `用法:
  wemind upgrade [--tag latest|beta] [--yes] [--no-restart] [--dry-run] [--runner builtin|pm2]
                                     升级全局 CLI（以及已安装的 TUI）
  --yes                              有未完成任务时也继续
  --no-restart                       升级后不重启之前运行的 daemon
  --dry-run                          只显示计划，不停止/安装
  --runner <builtin|pm2>             重启时使用的 runner（默认沿用 WEMIND_RUNNER）`;

export type UpgradeOptions = {
  tag: string;
  yes: boolean;
  restart: boolean;
  dryRun: boolean;
  runner?: string;
};

function parseArgs(rest: string[]): UpgradeOptions {
  const opts: UpgradeOptions = { tag: "latest", yes: false, restart: true, dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--yes" || arg === "-y") opts.yes = true;
    else if (arg === "--no-restart") opts.restart = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--tag" || arg === "--runner") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`${arg} 缺少参数值`);
      if (arg === "--tag") {
        // dist-tag 只允许安全字符；这个值会进 helper 的 shell 命令行。
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw new Error(`--tag 不合法：${value}`);
        opts.tag = value;
      } else {
        if (value !== "builtin" && value !== "pm2")
          throw new Error("--runner 只支持 builtin 或 pm2");
        opts.runner = value;
      }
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

function activeTaskCount(): number {
  let total = 0;
  for (const account of listAccounts()) {
    const store = loadTaskStore(accountDir(account.key));
    total += store.tasks.filter(
      (task) => task.status === "pending" || task.status === "running" || task.status === "waiting",
    ).length;
  }
  return total;
}

async function confirmActiveTasks(count: number): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`还有 ${count} 个未完成任务；非交互环境请加 --yes 再升级。`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`还有 ${count} 个未完成任务，升级会中断它们。继续？[y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error("已取消升级。");
  } finally {
    rl.close();
  }
}

/** 用绝对 CLI 路径重启，避免 helper 从当前目录/A PATH 里找 wemind.cmd。 */
function restartStopped(keys: string[], runner?: string): void {
  for (const key of keys) {
    try {
      startDaemon(key, runner);
    } catch {
      // 单个账号失败不影响其他账号；调用方会看到最终日志。
    }
  }
}

export function buildUpgradeHelperScript(
  opts: UpgradeOptions,
  running: string[],
  tui: TuiInstallation | null,
  logFile: string,
  cliPath: string = process.argv[1] ?? "",
): string {
  const restarts = opts.restart ? running : [];
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  return `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const log = ${JSON.stringify(logFile)};
const script = ${JSON.stringify(path.join(os.tmpdir(), `wemind-upgrade-${process.pid}.mjs`))};
const npm = ${JSON.stringify(npm)};
const cli = ${JSON.stringify(cliPath)};
const tag = ${JSON.stringify(opts.tag)};
const restarts = ${JSON.stringify(restarts)};
const runner = ${JSON.stringify(opts.runner ?? process.env.WEMIND_RUNNER ?? "")};
const write = (s) => { try {
  try { if (fs.statSync(log).size > 5 * 1024 * 1024) fs.renameSync(log, log + ".1"); } catch {}
  fs.appendFileSync(log, \`[\${new Date().toISOString()}] \${s}\\n\`);
} catch {} };
const run = (bin, args) => {
  try {
    execFileSync(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
      windowsHide: true,
      env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
    });
    return true;
  } catch (error) {
    const detail = error?.stderr?.toString?.() || error?.stdout?.toString?.() || error?.message || String(error);
    write(\`失败：\${bin} \${args.join(" ")}：\${detail}\`);
    return false;
  }
};
const restart = () => {
  let failed = 0;
  for (const key of restarts) {
    const args = [cli, "start", key];
    if (runner) args.push("--runner", runner);
    if (!run(process.execPath, args)) { write(\`重启 \${key} 失败\`); failed += 1; }
  }
  return failed;
};
write("开始升级");
await new Promise((resolve) => setTimeout(resolve, 1000));
const cliOk = run(npm, ["install", "-g", \`@wemind/cli@\${tag}\`]);
if (!cliOk) {
  write("CLI 升级失败，尝试重启原 daemon");
  const failed = restart();
  write(failed ? "升级失败，部分账号未能恢复" : "升级失败，原 daemon 已恢复");
  try { fs.unlinkSync(script); } catch {}
  process.exit(1);
}
write("CLI 升级完成");
if (${tui ? "true" : "false"}) {
  const tuiOk = run(npm, ["install", "-g", \`@wemind/tui@\${tag}\`]);
  if (!tuiOk) write("CLI 已升级，TUI 升级失败（不影响 CLI）");
}
const failed = restart();
write(failed ? "升级完成，但有账号重启失败" : "全部完成");
try { fs.unlinkSync(script); } catch {}
process.exit(failed ? 1 : 0);
`;
}

async function acquireLock(): Promise<string> {
  const file = path.join(WEMIND_ROOT, "upgrade.lock");
  try {
    const old = Number(JSON.parse(fs.readFileSync(file, "utf8")).pid);
    if (old && old !== process.pid) {
      try {
        process.kill(old, 0);
        throw new Error(`另一个 wemind upgrade 正在运行（pid ${old}）`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("另一个")) throw error;
  }
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), {
    mode: 0o600,
  });
  return file;
}

export async function cmdUpgrade(rest: string[]): Promise<string> {
  if (rest.includes("--help") || rest.includes("-h")) return USAGE;
  const opts = parseArgs(rest);
  const root = await npmGlobalRoot();
  const rawSelf = path.resolve(process.argv[1] ?? "");
  let self = rawSelf;
  try {
    self = fs.realpathSync(rawSelf);
  } catch {
    // 保留原始路径，下面的错误信息会告诉用户手动命令。
  }
  const cliDir = path.join(root, "@wemind", "cli");
  const rel = path.relative(cliDir, self);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `wemind upgrade 只支持全局安装。当前运行的是 ${self}；请手动运行 npm install -g @wemind/cli@${opts.tag}。`,
    );
  }

  const tui = readInstalled(root);
  const running = runningAccounts();
  const active = activeTaskCount();

  // dry-run 只展示计划，不检查 TUI 是否开着，也不弹确认。
  if (opts.dryRun) {
    let target = "";
    try {
      target = await npmViewVersion("@wemind/cli", opts.tag);
    } catch {
      target = "（无法查询 registry）";
    }
    return [
      `当前 CLI：${CLI_VERSION}`,
      `目标 CLI：${target}`,
      tui ? `已安装 TUI：${tui.version}；将按同一 tag 升级` : "未安装 TUI，跳过",
      `运行中的账号：${running.length ? running.join(", ") : "无"}`,
      `未完成任务：${active}`,
      opts.restart ? "升级后重启之前运行的账号" : "升级后不重启",
      "（dry-run，未停止服务、未安装）",
    ].join("\n");
  }

  if (await isTuiRunning()) {
    throw new Error("TUI 正在运行，请先退出 TUI 再升级（避免 Windows 占用可执行文件）。");
  }

  // TUI 是可选组件：平台包缺失/平台不支持时不阻塞 CLI 升级。
  const tuiUsable = tui && tui.binary ? tui : null;
  if (tui && !tuiUsable) {
    process.stderr.write("TUI 已安装但平台包缺失，跳过 TUI 升级。\\n");
  }

  let targetCli = "";
  try {
    targetCli = await npmViewVersion("@wemind/cli", opts.tag);
  } catch {
    // 离线时仍允许升级，由 npm 自己报错并回滚。
  }
  let targetTui = "";
  if (tuiUsable) {
    try {
      targetTui = await npmViewVersion("@wemind/tui", opts.tag);
    } catch {
      targetTui = "";
    }
  }
  if (targetCli && targetCli === CLI_VERSION && (!tuiUsable || targetTui === tuiUsable.version)) {
    return `已经是最新版本：CLI ${CLI_VERSION}${tuiUsable ? `，TUI ${tuiUsable.version}` : ""}。`;
  }

  if (active > 0 && !opts.yes) await confirmActiveTasks(active);

  const lock = await acquireLock();
  const stopped: string[] = [];
  try {
    for (const key of running) {
      const result = stopDaemon(key);
      if (!result.ok) {
        restartStopped(stopped, opts.runner);
        throw new Error(
          `停止账号 ${key} 失败：${result.msg}\n请手动运行 wemind stop ${key}，再重新执行 wemind upgrade。`,
        );
      }
      stopped.push(key);
    }

    const logFile = path.join(WEMIND_ROOT, "upgrade.log");
    const scriptFile = path.join(os.tmpdir(), `wemind-upgrade-${process.pid}.mjs`);
    try {
      fs.writeFileSync(scriptFile, buildUpgradeHelperScript(opts, stopped, tuiUsable, logFile), {
        mode: 0o600,
      });
      const child = spawn(process.execPath, [scriptFile], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, WEMIND_UPGRADE_LOCK: lock },
      });
      child.on("error", () => restartStopped(stopped, opts.runner));
      child.unref();
    } catch (error) {
      restartStopped(stopped, opts.runner);
      try {
        fs.rmSync(lock, { force: true });
      } catch {}
      throw error;
    }
  } catch (error) {
    try {
      fs.rmSync(lock, { force: true });
    } catch {}
    throw error;
  }

  return [
    `已停止 ${stopped.length} 个运行中的账号，升级在后台继续。`,
    `日志：${path.join(WEMIND_ROOT, "upgrade.log")}`,
    opts.restart ? "升级完成后会重启之前运行的账号。" : "按 --no-restart，升级后不重启。",
  ].join("\n");
}

export { USAGE as UPGRADE_USAGE };
