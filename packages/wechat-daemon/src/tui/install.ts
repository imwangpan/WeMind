import fs from "node:fs";
import path from "node:path";

import { spawnAgent } from "../shared/process/spawn-agent.js";

/** 对外的 TUI 元包；平台包由它的 optionalDependencies 带入。 */
export const TUI_PACKAGE = "@wemind/tui";

export type TuiTarget = {
  platform: NodeJS.Platform;
  arch: string;
  tag: string;
  packageName: string;
  binaryName: string;
};

export type TuiInstallation = {
  version: string;
  minCliVersion: string;
  platformVersion: string | null;
  root: string;
  packageDir: string;
  target: TuiTarget;
  binary: string | null;
};

export type TuiCliCheck = {
  ok: boolean;
  reason?: string;
};

export type CommandResult = { code: number | null; stdout: string; stderr: string };
export type CommandRunner = (
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

const PLATFORM_ARCHES: Record<string, string[]> = {
  win32: ["x64"],
  darwin: ["x64", "arm64"],
  linux: ["x64", "arm64"],
};

export function resolveTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): TuiTarget {
  const arches = PLATFORM_ARCHES[platform];
  if (!arches) throw new Error(`暂不支持 ${platform} 上的 TUI`);
  if (!arches.includes(arch)) throw new Error(`暂不支持 ${platform}-${arch} 上的 TUI`);
  const tag = `${platform}-${arch}`;
  return {
    platform,
    arch,
    tag,
    packageName: `${TUI_PACKAGE}-${tag}`,
    binaryName: `wemind-tui${platform === "win32" ? ".exe" : ""}`,
  };
}

export function targetLabel(target: TuiTarget): string {
  return `${target.platform}-${target.arch}`;
}

function readPackage(file: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function platformDirCandidates(root: string, target: TuiTarget): string[] {
  const metaDir = path.join(root, TUI_PACKAGE);
  return [
    path.join(metaDir, "node_modules", target.packageName),
    path.join(root, target.packageName),
  ];
}

/**
 * 读取全局安装的 TUI；元包不存在返回 null。
 * 平台包可能被 npm 提升到顶层，也可能嵌在元包下，两处都查。
 */
export function readInstalled(root: string, target?: TuiTarget): TuiInstallation | null {
  let actual: TuiTarget;
  try {
    actual = target ?? resolveTarget();
  } catch {
    // 不支持的平台只影响 TUI，不能让 CLI 升级/状态查询整个失败。
    return null;
  }
  const packageDir = path.join(root, TUI_PACKAGE);
  const meta = readPackage(path.join(packageDir, "package.json"));
  if (!meta || typeof meta.version !== "string") return null;

  let platformVersion: string | null = null;
  let binary: string | null = null;
  for (const dir of platformDirCandidates(root, actual)) {
    const platformMeta = readPackage(path.join(dir, "package.json"));
    if (!platformMeta) continue;
    if (typeof platformMeta.version === "string") platformVersion = platformMeta.version;
    const candidate = path.join(dir, "bin", actual.binaryName);
    if (hasExecutable(candidate)) {
      binary = candidate;
      break;
    }
  }

  const wemind = meta.wemind;
  const minCliVersion =
    wemind &&
    typeof wemind === "object" &&
    typeof (wemind as { minCliVersion?: unknown }).minCliVersion === "string"
      ? (wemind as { minCliVersion: string }).minCliVersion
      : "0.0.0";

  return {
    version: meta.version,
    minCliVersion,
    platformVersion,
    root,
    packageDir,
    target: actual,
    binary,
  };
}

/** 只判断存在不够：Unix 包丢了 +x 时 status 会误报可用，启动才 EACCES。 */
function hasExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 比较版本号；只用于 minCliVersion/展示，不追求完整 semver 预发布排序。 */
export function compareVersions(a: string, b: string): number {
  const clean = (value: string) => value.replace(/^v/, "").split("+")[0];
  const [coreA, preA] = clean(a).split("-", 2);
  const [coreB, preB] = clean(b).split("-", 2);
  const pa = coreA.split(".").map((part) => Number(part) || 0);
  const pb = coreB.split(".").map((part) => Number(part) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const aa = preA.split(".");
  const bb = preB.split(".");
  for (let i = 0; i < Math.max(aa.length, bb.length); i += 1) {
    const x = aa[i];
    const y = bb[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function checkCliVersion(installation: TuiInstallation, cliVersion: string): TuiCliCheck {
  if (compareVersions(installation.minCliVersion, cliVersion) <= 0) return { ok: true };
  return {
    ok: false,
    reason: `TUI ${installation.version} 需要 WeMind CLI >= ${installation.minCliVersion}，当前是 ${cliVersion}；请先运行 wemind upgrade。`,
  };
}

export function checkPackage(installation: TuiInstallation): TuiCliCheck {
  if (!installation.binary) {
    return {
      ok: false,
      reason: `TUI 平台包缺失（${targetLabel(installation.target)}）；请重新运行 wemind tui install，并检查 npm 是否排除了 optionalDependencies。`,
    };
  }
  if (installation.platformVersion && installation.platformVersion !== installation.version) {
    return {
      ok: false,
      reason: `TUI 元包 ${installation.version} 与平台包 ${installation.platformVersion} 不一致；请重新运行 wemind tui install。`,
    };
  }
  return { ok: true };
}

export function checkInstallation(installation: TuiInstallation, cliVersion: string): TuiCliCheck {
  const pkg = checkPackage(installation);
  if (!pkg.ok) return pkg;
  return checkCliVersion(installation, cliVersion);
}

function outputTail(text: string, max = 2000): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

const defaultRunner: CommandRunner = async (bin, args, opts) => {
  const child = spawnAgent(
    { bin, args, shell: process.platform === "win32" },
    { cwd: opts.cwd, env: opts.env },
  );
  let stdout = "";
  let stderr = "";
  let killedByTimeout = false;
  const timer = setTimeout(() => {
    killedByTimeout = true;
    child.kill();
  }, 180_000);
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.length > 200_000) stdout = stdout.slice(-200_000);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.length > 200_000) stderr = stderr.slice(-200_000);
      });
      child.once("error", reject);
      child.once("close", () => {
        if (killedByTimeout) reject(new Error(`命令超时：${bin}`));
        else resolve();
      });
    });
  } finally {
    clearTimeout(timer);
  }
  return { code: child.exitCode, stdout, stderr };
};

function runOrThrow(
  runner: CommandRunner,
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CommandResult> {
  return runner(bin, args, opts).then((result) => {
    if (result.code !== 0) {
      const detail = outputTail(result.stderr || result.stdout) || `退出码 ${result.code}`;
      throw new Error(`${bin} ${args.join(" ")} 失败：${detail}`);
    }
    return result;
  });
}

/** npm 全局 node_modules；用当前 PATH 的 npm，不猜 nvm/volta 的目录。 */
export async function npmGlobalRoot(runner: CommandRunner = defaultRunner): Promise<string> {
  const result = await runOrThrow(runner, "npm", ["root", "-g"]);
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const root = lines.at(-1);
  if (!root) throw new Error("npm root -g 没有返回全局目录");
  return root;
}

/** 查询 registry 上的版本；失败抛错，由调用方决定是否阻断。 */
export async function npmViewVersion(
  packageName: string,
  tag: string,
  runner: CommandRunner = defaultRunner,
): Promise<string> {
  const result = await runOrThrow(runner, "npm", ["view", `${packageName}@${tag}`, "version"]);
  const version = result.stdout.trim().split(/\r?\n/).at(-1)?.trim();
  if (!version) throw new Error(`npm view ${packageName}@${tag} 没有返回版本`);
  return version;
}

export type InstallOptions = {
  fromFile?: string;
  tag?: string;
  runner?: CommandRunner;
};

/** 安装/升级全局 TUI；命令与手工 npm 完全一致。 */
export async function installTui(options: InstallOptions = {}): Promise<TuiInstallation> {
  const runner = options.runner ?? defaultRunner;
  const spec = options.fromFile
    ? path.resolve(options.fromFile)
    : `${TUI_PACKAGE}@${options.tag ?? "latest"}`;
  if (options.fromFile && !fs.existsSync(spec)) throw new Error(`找不到安装包：${spec}`);
  await runOrThrow(runner, "npm", ["install", "-g", spec]);
  const root = await npmGlobalRoot(runner);
  const installation = readInstalled(root);
  if (!installation) throw new Error("npm 安装完成，但没有找到 @wemind/tui");
  const check = checkPackage(installation);
  if (!check.ok) throw new Error(check.reason);
  return installation;
}

/** 卸载全局 TUI；与手工 npm uninstall 一致。 */
export async function uninstallTui(runner: CommandRunner = defaultRunner): Promise<void> {
  await runOrThrow(runner, "npm", ["uninstall", "-g", TUI_PACKAGE]);
}
