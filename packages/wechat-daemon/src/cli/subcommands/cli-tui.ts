import { spawnAgentInteractive } from "../../shared/process/spawn-agent.js";
import { isTuiRunning } from "./upgrade.js";
import { CLI_VERSION } from "../../shared/version.js";
import {
  checkCliVersion,
  checkPackage,
  installTui,
  npmGlobalRoot,
  readInstalled,
  resolveTarget,
  targetLabel,
  uninstallTui,
  type TuiInstallation,
} from "../../tui/install.js";

const USAGE = `用法:
  wemind tui                         打开 TUI 运维面板
  wemind tui --install               安装最新 TUI，再打开
  wemind tui install [--from-file 包.tgz]
                                     全局安装最新 TUI
  wemind tui status                  查看全局 TUI 版本、路径与兼容性
  wemind tui uninstall               全局卸载 TUI`;

function takeValue(rest: string[], flag: string): string | undefined {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const value = rest[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少参数值`);
  rest.splice(i, 2);
  return value;
}

function assertNoArgs(rest: string[], usage: string): void {
  if (rest.length > 0) throw new Error(`不认识的参数：${rest.join(" ")}\n${usage}`);
}

async function readGlobal(): Promise<TuiInstallation | null> {
  const root = await npmGlobalRoot();
  return readInstalled(root);
}

function assertUsable(installation: TuiInstallation): string {
  const pkg = checkPackage(installation);
  if (!pkg.ok) throw new Error(pkg.reason);
  const cli = checkCliVersion(installation, CLI_VERSION);
  if (!cli.ok) throw new Error(cli.reason);
  return installation.binary as string;
}

async function ensureTui(): Promise<string> {
  const installation = await readGlobal();
  if (!installation) {
    throw new Error(
      `TUI 还没有安装。运行 wemind tui install 安装最新版本（当前 CLI ${CLI_VERSION}）。`,
    );
  }
  return assertUsable(installation);
}

async function installCommand(rest: string[]): Promise<string> {
  const fromFile = takeValue(rest, "--from-file");
  assertNoArgs(rest, USAGE);
  if (await isTuiRunning()) throw new Error("TUI 正在运行，请先退出 TUI 再安装/升级。");
  const installation = await installTui(fromFile ? { fromFile } : {});
  const cli = checkCliVersion(installation, CLI_VERSION);
  if (!cli.ok) throw new Error(cli.reason);
  return `安装完成：${installation.version}（${targetLabel(installation.target)}）\n位置：${installation.binary}`;
}

async function launchTui(binary: string): Promise<void> {
  const child = spawnAgentInteractive(
    { bin: binary, args: [], shell: false },
    { env: process.env, cwd: process.cwd() },
  );
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolve(exitCode));
  });
  if (code !== 0) process.exitCode = code ?? 1;
}

export async function cmdTui(rest: string[]): Promise<string | void> {
  if (rest.includes("--help") || rest.includes("-h") || rest[0] === "help") return USAGE;
  const sub = rest.shift();

  if (sub === "--install") {
    assertNoArgs(rest, USAGE);
    if (await isTuiRunning()) throw new Error("TUI 正在运行，请先退出 TUI 再安装/升级。");
    const installation = await installTui();
    const cli = checkCliVersion(installation, CLI_VERSION);
    if (!cli.ok) throw new Error(cli.reason);
    return launchTui(installation.binary as string);
  }
  if (sub === "install") return installCommand(rest);
  if (sub === "status") {
    assertNoArgs(rest, USAGE);
    const target = resolveTarget();
    const installation = await readGlobal();
    if (!installation) {
      return `还没有安装 TUI（当前平台 ${targetLabel(target)}，当前 CLI ${CLI_VERSION}）。\n运行 wemind tui install 安装。`;
    }
    const pkg = checkPackage(installation);
    const cli = checkCliVersion(installation, CLI_VERSION);
    const state = pkg.ok && cli.ok ? "可用" : "不可用";
    const lines = [
      `TUI ${installation.version}（${targetLabel(installation.target)}）${state}`,
      `最低 CLI：${installation.minCliVersion}；当前 CLI：${CLI_VERSION}`,
      `全局目录：${installation.root}`,
      `安装目录：${installation.packageDir}`,
      `可执行文件：${installation.binary ?? "缺失"}`,
    ];
    if (!pkg.ok) lines.push(`问题：${pkg.reason}`);
    if (!cli.ok) lines.push(`问题：${cli.reason}`);
    return lines.join("\n");
  }
  if (sub === "uninstall") {
    assertNoArgs(rest, USAGE);
    if (await isTuiRunning()) throw new Error("TUI 正在运行，请先退出 TUI 再卸载。");
    await uninstallTui();
    return "已卸载全局 TUI。";
  }
  if (sub !== undefined) throw new Error(`未知的 tui 子命令：${sub}\n${USAGE}`);

  const binary = await ensureTui();
  return launchTui(binary);
}
