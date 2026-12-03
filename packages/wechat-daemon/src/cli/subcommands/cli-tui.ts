import { spawnAgentInteractive } from "../../shared/process/spawn-agent.js";
import { CLI_VERSION } from "../../shared/version.js";
import {
  install,
  isInstalled,
  prune,
  remove,
  removeAll,
  resolveTarget,
  status,
  tuiBinaryPath,
  type TuiTarget,
} from "../../tui/install.js";

const USAGE = `用法:
  wemind tui                         打开 TUI 运维面板
  wemind tui --install               先安装当前版本，再打开
  wemind tui install [--version X] [--from-file 包.tgz]
                                     安装原生 TUI（默认当前 CLI 版本）
  wemind tui status                  查看已安装版本、平台与占用空间
  wemind tui prune [--keep N]        只保留最近 N 个版本（默认 2）
  wemind tui uninstall [--version X|--all]
                                     删除指定版本或全部 TUI 缓存`;

function takeValue(rest: string[], flag: string): string | undefined {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const value = rest[i + 1];
  if (!value || value.startsWith("--")) throw new Error(`${flag} 缺少参数值`);
  rest.splice(i, 2);
  return value;
}

function takeFlag(rest: string[], flag: string): boolean {
  const i = rest.indexOf(flag);
  if (i < 0) return false;
  rest.splice(i, 1);
  return true;
}

function parseVersion(rest: string[]): string {
  return takeValue(rest, "--version") ?? CLI_VERSION;
}

function assertNoArgs(rest: string[], usage: string): void {
  if (rest.length > 0) throw new Error(`不认识的参数：${rest.join(" ")}\n${usage}`);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function targetLabel(target: TuiTarget): string {
  return `${target.platform}-${target.arch}`;
}

async function autoUpgrade(): Promise<string> {
  // 安装脚本里跑：只有已经装过 TUI 才顺带升级，任何失败都不能影响主包安装。
  try {
    if (process.getuid?.() === 0) return "";
    if (!status().some((row) => row.binary)) return "";
    await install(CLI_VERSION);
  } catch {
    // 网络、权限、锁冲突都留给用户下次打开 TUI 时处理。
  }
  return "";
}

async function installCommand(rest: string[]): Promise<string> {
  const version = parseVersion(rest);
  const fromFile = takeValue(rest, "--from-file");
  assertNoArgs(rest, USAGE);
  const result = await install(version, fromFile ? { fromFile } : {});
  const action = result.alreadyInstalled ? "已安装" : "安装完成";
  return `${action}：${result.manifest.package}@${version}（${targetLabel(result.target)}）\n位置：${result.binary}`;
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

async function ensureInstalled(): Promise<string> {
  const target = resolveTarget();
  if (isInstalled(CLI_VERSION, target)) {
    return tuiBinaryPath(CLI_VERSION, target);
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`TUI 还没有安装。运行 wemind tui install 先安装 ${CLI_VERSION}。`);
  }
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(
      `TUI ${CLI_VERSION}（${targetLabel(target)}）还没有安装，现在下载吗？[y/N] `,
    );
    if (!/^y(es)?$/i.test(answer.trim())) throw new Error("已取消；需要时运行 wemind tui install");
  } finally {
    rl.close();
  }
  const result = await install(CLI_VERSION);
  return result.binary;
}

export async function cmdTui(rest: string[]): Promise<string | void> {
  if (rest.includes("--help") || rest.includes("-h") || rest[0] === "help") return USAGE;
  const sub = rest.shift();
  if (sub === "--install") {
    const version = parseVersion(rest);
    assertNoArgs(rest, USAGE);
    const result = await install(version);
    return launchTui(result.binary);
  }
  if (sub === "--auto-upgrade") return autoUpgrade();
  if (sub === "install") return installCommand(rest);
  if (sub === "status") {
    assertNoArgs(rest, USAGE);
    const target = resolveTarget();
    const rows = status();
    if (rows.length === 0) return `还没有安装 TUI（当前平台 ${targetLabel(target)}）。`;
    const lines = rows.map((row) => {
      const state = row.binary ? "可用" : "文件缺失";
      return `  ${row.version}  ${targetLabel(row.target)}  ${state}  ${formatBytes(row.sizeBytes)}`;
    });
    return `已安装的 TUI（当前 CLI ${CLI_VERSION}）：\n${lines.join("\n")}`;
  }
  if (sub === "prune") {
    const keepText = takeValue(rest, "--keep");
    assertNoArgs(rest, USAGE);
    const keep = keepText === undefined ? 2 : Number(keepText);
    const result = prune(keep);
    const lines = [
      result.removed.length ? `已删除：${result.removed.join("、")}` : "没有需要删除的旧版本。",
    ];
    for (const item of result.failed) lines.push(`删除失败 ${item.version}：${item.reason}`);
    return lines.join("\n");
  }
  if (sub === "uninstall") {
    const all = takeFlag(rest, "--all");
    const version = takeValue(rest, "--version") ?? CLI_VERSION;
    assertNoArgs(rest, USAGE);
    const result = all ? removeAll() : remove(version);
    const lines = [
      result.removed.length
        ? `已删除：${result.removed.join("、")}`
        : all
          ? "没有已安装的 TUI。"
          : `没有安装 ${version}。`,
    ];
    for (const item of result.failed) lines.push(`删除失败 ${item.version}：${item.reason}`);
    return lines.join("\n");
  }
  if (sub !== undefined) throw new Error(`未知的 tui 子命令：${sub}\n${USAGE}`);

  const binary = await ensureInstalled();
  return launchTui(binary);
}
