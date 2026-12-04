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
  checkPackage,
  npmGlobalRoot,
  readInstalled,
  type TuiInstallation,
} from "../../tui/install.js";
import { daemonAlive } from "../cli-context.js";
import { stopDaemon } from "../process-lifecycle.js";

const USAGE = `用法:
  wemind upgrade [--tag latest|beta] [--yes] [--no-restart] [--dry-run]
                                     升级全局 CLI（以及已安装的 TUI）
  --yes                              有未完成任务时也继续
  --no-restart                       升级后不重启之前运行的 daemon
  --dry-run                          只显示计划，不停止/安装`;

export type UpgradeOptions = {
  tag: string;
  yes: boolean;
  restart: boolean;
  dryRun: boolean;
};

function parseArgs(rest: string[]): UpgradeOptions {
  const opts: UpgradeOptions = { tag: "latest", yes: false, restart: true, dryRun: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--yes" || arg === "-y") opts.yes = true;
    else if (arg === "--no-restart") opts.restart = false;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--tag") {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error("--tag 缺少参数值");
      opts.tag = value;
    } else throw new Error(`不认识的参数：${arg}\n${USAGE}`);
  }
  return opts;
}

async function isTuiRunning(): Promise<boolean> {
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
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString();
  });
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

export function buildUpgradeHelperScript(
  opts: UpgradeOptions,
  running: string[],
  tui: TuiInstallation | null,
  logFile: string,
): string {
  const packages = [`@wemind/cli@${opts.tag}`];
  if (tui) packages.push(`@wemind/tui@${opts.tag}`);
  const restarts = opts.restart ? running : [];
  return `import { execFileSync } from "node:child_process";
import fs from "node:fs";
const log = ${JSON.stringify(logFile)};
const write = (s) => { try { fs.appendFileSync(log, \`[\${new Date().toISOString()}] \${s}\\n\`); } catch {} };
const run = (bin, args) => {
  try {
    execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"], shell: true, windowsHide: true });
    return true;
  } catch (error) {
    const detail = error?.stderr?.toString?.() || error?.stdout?.toString?.() || error?.message || String(error);
    write(\`失败：\${bin} \${args.join(" ")}：\${detail}\`);
    return false;
  }
};
write("开始升级");
await new Promise((resolve) => setTimeout(resolve, 1000));
const ok = run(${process.platform === "win32" ? '"npm.cmd"' : '"npm"'}, ["install", "-g", ${packages.map((p) => JSON.stringify(p)).join(", ")}]);
if (!ok) { write("升级失败，不重启 daemon"); process.exit(1); }
write("升级完成");
for (const key of ${JSON.stringify(restarts)}) {
  if (!run(${process.platform === "win32" ? '"wemind.cmd"' : '"wemind"'}, ["start", key])) write(\`重启 \${key} 失败\`);
}
write("全部完成");
`;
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
  if (!self.startsWith(cliDir + path.sep)) {
    throw new Error(
      `wemind upgrade 只支持全局安装。当前运行的是 ${self}；请手动运行 npm install -g @wemind/cli@${opts.tag}。`,
    );
  }
  if (await isTuiRunning()) {
    throw new Error("TUI 正在运行，请先退出 TUI 再升级（避免 Windows 占用可执行文件）。");
  }

  const tui = readInstalled(root);
  if (tui) {
    const pkg = checkPackage(tui);
    if (!pkg.ok) throw new Error(pkg.reason);
  }

  const running = runningAccounts();
  const active = activeTaskCount();
  if (active > 0 && !opts.yes) await confirmActiveTasks(active);

  if (opts.dryRun) {
    return [
      `当前 CLI：${CLI_VERSION}`,
      `升级到：@wemind/cli@${opts.tag}`,
      tui ? `同时升级：@wemind/tui@${opts.tag}` : "未安装 TUI，跳过",
      `运行中的账号：${running.length ? running.join(", ") : "无"}`,
      `未完成任务：${active}`,
      opts.restart ? "升级后重启之前运行的账号" : "升级后不重启",
      "（dry-run，未停止服务、未安装）",
    ].join("\n");
  }

  const stopped: string[] = [];
  for (const key of running) {
    const result = stopDaemon(key);
    if (!result.ok) {
      throw new Error(
        `停止账号 ${key} 失败：${result.msg}\n请手动运行 wemind stop ${key}，再重新执行 wemind upgrade。`,
      );
    }
    stopped.push(key);
  }

  const logFile = path.join(WEMIND_ROOT, "upgrade.log");
  const scriptFile = path.join(os.tmpdir(), `wemind-upgrade-${process.pid}.mjs`);
  fs.writeFileSync(scriptFile, buildUpgradeHelperScript(opts, stopped, tui, logFile), {
    mode: 0o600,
  });
  // 升级 helper 必须在当前进程退出后继续跑；spawnAgent 会把 stdio 接在父进程上，不能 detach。
  const child = spawn(process.execPath, [scriptFile], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return [
    `已停止 ${stopped.length} 个运行中的账号，升级在后台继续。`,
    `日志：${logFile}`,
    opts.restart ? "升级完成后会重启之前运行的账号。" : "按 --no-restart，升级后不重启。",
  ].join("\n");
}

export { USAGE as UPGRADE_USAGE };
