import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { spawnAgent } from "../shared/process/spawn-agent.js";

/** 支持的原生 TUI 目标；平台包名与目标一一对应。 */
export type TuiTarget = {
  platform: NodeJS.Platform;
  arch: string;
  tag: string;
  packageName: string;
  binaryName: string;
};

export type TuiManifest = {
  manifestVersion: 1;
  package: string;
  version: string;
  platform: string;
  arch: string;
  source: string;
  installedAt: string;
  binary: string;
  sha512?: string;
};

export type TuiInstallResult = {
  version: string;
  target: TuiTarget;
  dir: string;
  binary: string;
  manifest: TuiManifest;
  alreadyInstalled: boolean;
};

export type TuiStatusRow = {
  version: string;
  target: TuiTarget;
  dir: string;
  binary: string | null;
  sizeBytes: number;
  manifest: TuiManifest | null;
};

export type TuiRemoveResult = {
  removed: string[];
  failed: Array<{ version: string; reason: string }>;
};

export type CommandResult = { code: number | null; stdout: string; stderr: string };
export type CommandRunner = (
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<CommandResult>;

export type InstallOptions = {
  root?: string;
  fromFile?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  runner?: CommandRunner;
  now?: Date;
};

const PLATFORM_ARCHES: Record<string, string[]> = {
  win32: ["x64"],
  darwin: ["x64", "arm64"],
  linux: ["x64", "arm64"],
};

/** 缓存根目录；测试和高级用户可用 WEMIND_TUI_CACHE 覆盖。 */
export function tuiRoot(root = WEMIND_ROOT): string {
  return process.env.WEMIND_TUI_CACHE?.trim() || path.join(root, "tui");
}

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
    packageName: `@wemind/tui-${tag}`,
    binaryName: `wemind-tui${platform === "win32" ? ".exe" : ""}`,
  };
}

export function tuiDir(version: string, target: TuiTarget, root = WEMIND_ROOT): string {
  return path.join(tuiRoot(root), version, target.tag);
}

/** npm 安装与 tar 解包的目录结构不同，两个位置都认。 */
export function tuiBinaryPath(version: string, target: TuiTarget, root = WEMIND_ROOT): string {
  const dir = tuiDir(version, target, root);
  const npmPath = path.join(dir, "node_modules", target.packageName, "bin", target.binaryName);
  if (fs.existsSync(npmPath)) return npmPath;
  return path.join(dir, "bin", target.binaryName);
}

export function isInstalled(version: string, target: TuiTarget, root = WEMIND_ROOT): boolean {
  return fs.existsSync(tuiBinaryPath(version, target, root));
}

function readManifest(dir: string): TuiManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    if (parsed?.manifestVersion !== 1 || typeof parsed.package !== "string") return null;
    return parsed as TuiManifest;
  } catch {
    return null;
  }
}

function writeManifest(dir: string, manifest: TuiManifest): void {
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
}

function writeCurrent(root: string, version: string, target: TuiTarget): void {
  try {
    fs.writeFileSync(
      path.join(tuiRoot(root), "current.json"),
      `${JSON.stringify({ version, platform: target.platform, arch: target.arch }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // 指针只是展示用；写失败不影响已安装的 TUI。
  }
}

function outputTail(text: string, max = 2000): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

function isMissingCommand(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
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
  opts: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<CommandResult> {
  return runner(bin, args, opts).then((result) => {
    if (result.code !== 0) {
      const detail = outputTail(result.stderr || result.stdout) || `退出码 ${result.code}`;
      throw new Error(`${bin} ${args[0] ?? ""} 失败：${detail}`);
    }
    return result;
  });
}

async function installWithNpm(
  spec: string,
  temp: string,
  target: TuiTarget,
  runner: CommandRunner,
): Promise<{ sourceDir: string; binary: string }> {
  const args = [
    "install",
    "--prefix",
    temp,
    "--no-save",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    "--ignore-scripts",
    spec,
  ];
  await runOrThrow(runner, "npm", args, { cwd: temp });
  const binary = path.join(temp, "node_modules", target.packageName, "bin", target.binaryName);
  if (!fs.existsSync(binary)) throw new Error(`安装包没有提供 ${target.binaryName}`);
  return { sourceDir: temp, binary };
}

async function installFromTar(
  file: string,
  temp: string,
  target: TuiTarget,
  runner: CommandRunner,
): Promise<{ sourceDir: string; binary: string }> {
  await runOrThrow(runner, "tar", ["-xzf", file, "-C", temp], { cwd: temp });
  const sourceDir = path.join(temp, "package");
  const binary = path.join(sourceDir, "bin", target.binaryName);
  if (!fs.existsSync(binary)) throw new Error(`压缩包没有提供 ${target.binaryName}`);
  return { sourceDir, binary };
}

function acquireLock(root: string): () => void {
  fs.mkdirSync(tuiRoot(root), { recursive: true });
  const lock = path.join(tuiRoot(root), ".install.lock");
  const staleAfter = 30 * 60 * 1000;
  try {
    const fd = fs.openSync(lock, "wx");
    fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
    fs.closeSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw err;
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > staleAfter) fs.unlinkSync(lock);
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code !== "ENOENT") throw inner;
    }
    try {
      const fd = fs.openSync(lock, "wx");
      fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`);
      fs.closeSync(fd);
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("另一个 TUI 安装正在进行，请稍后再试");
      }
      throw inner;
    }
  }
  return () => {
    try {
      fs.unlinkSync(lock);
    } catch {
      // 锁已经不在（例如被手动清理）时不必报错。
    }
  };
}

function sha512(file: string): string {
  return crypto.createHash("sha512").update(fs.readFileSync(file)).digest("hex");
}

/** 安装指定版本到版本化缓存。已装且非 --from-file 时直接返回。 */
export async function install(
  version: string,
  options: InstallOptions = {},
): Promise<TuiInstallResult> {
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`版本号不合法：${version}`);
  }
  const target = resolveTarget(options.platform, options.arch);
  const root = options.root ?? WEMIND_ROOT;
  const dir = tuiDir(version, target, root);
  const installedBinary = tuiBinaryPath(version, target, root);
  if (!options.fromFile && fs.existsSync(installedBinary)) {
    const manifest = readManifest(dir);
    if (manifest) {
      return { version, target, dir, binary: installedBinary, manifest, alreadyInstalled: true };
    }
  }

  const release = acquireLock(root);
  const temp = fs.mkdtempSync(path.join(tuiRoot(root), ".install-"));
  const runner = options.runner ?? defaultRunner;
  try {
    let sourceDir: string;
    let sourceBinary: string;
    let source: string;
    let integrity: string | undefined;
    if (options.fromFile) {
      const file = path.resolve(options.fromFile);
      if (!fs.existsSync(file)) throw new Error(`找不到安装包：${file}`);
      source = `file:${path.basename(file)}`;
      integrity = sha512(file);
      try {
        ({ sourceDir, binary: sourceBinary } = await installWithNpm(file, temp, target, runner));
      } catch (err) {
        if (!isMissingCommand(err)) throw err;
        ({ sourceDir, binary: sourceBinary } = await installFromTar(file, temp, target, runner));
      }
    } else {
      source = target.packageName;
      ({ sourceDir, binary: sourceBinary } = await installWithNpm(
        `${target.packageName}@${version}`,
        temp,
        target,
        runner,
      ));
    }

    const manifest: TuiManifest = {
      manifestVersion: 1,
      package: target.packageName,
      version,
      platform: target.platform,
      arch: target.arch,
      source,
      installedAt: (options.now ?? new Date()).toISOString(),
      binary: path.relative(sourceDir, sourceBinary),
      ...(integrity ? { sha512: integrity } : {}),
    };
    writeManifest(sourceDir, manifest);

    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(sourceDir, dir);
    writeCurrent(root, version, target);

    const binary = tuiBinaryPath(version, target, root);
    if (!fs.existsSync(binary)) throw new Error("安装完成后找不到 TUI 可执行文件");
    return { version, target, dir, binary, manifest, alreadyInstalled: false };
  } finally {
    try {
      fs.rmSync(temp, { recursive: true, force: true });
    } catch {
      // 安装失败时临时目录可能被占用；下次由 prune 清理。
    }
    release();
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((part) => Number(part) || 0);
  const pb = b.split(/[.+-]/).map((part) => Number(part) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

function listVersions(root: string): string[] {
  try {
    return fs
      .readdirSync(tuiRoot(root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+/.test(entry.name))
      .map((entry) => entry.name)
      .sort(compareVersions);
  } catch {
    return [];
  }
}

function directorySize(dir: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) total += directorySize(abs);
      else total += fs.statSync(abs).size;
    }
  } catch {
    return total;
  }
  return total;
}

export function status(root = WEMIND_ROOT): TuiStatusRow[] {
  const rows: TuiStatusRow[] = [];
  for (const version of listVersions(root).reverse()) {
    const versionDir = path.join(tuiRoot(root), version);
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(versionDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z0-9]+-[a-z0-9]+$/.test(entry.name)) continue;
      const [platform, arch] = entry.name.split("-");
      let target: TuiTarget;
      try {
        target = resolveTarget(platform as NodeJS.Platform, arch);
      } catch {
        continue;
      }
      const dir = tuiDir(version, target, root);
      const binary = tuiBinaryPath(version, target, root);
      rows.push({
        version,
        target,
        dir,
        binary: fs.existsSync(binary) ? binary : null,
        sizeBytes: directorySize(dir),
        manifest: readManifest(dir),
      });
    }
  }
  return rows;
}

/** 保留最新 keep 个版本；删除失败的版本留到下次。 */
export function prune(keep = 2, root = WEMIND_ROOT): TuiRemoveResult {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("--keep 必须是大于 0 的整数");
  const versions = listVersions(root);
  const removeVersions = versions.slice(0, Math.max(0, versions.length - keep));
  const result: TuiRemoveResult = { removed: [], failed: [] };
  for (const version of removeVersions) {
    const one = remove(version, root);
    result.removed.push(...one.removed);
    result.failed.push(...one.failed);
  }
  return result;
}

/** 删除一个版本。 */
export function remove(version: string, root = WEMIND_ROOT): TuiRemoveResult {
  const dir = path.join(tuiRoot(root), version);
  if (!fs.existsSync(dir)) return { removed: [], failed: [] };
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    const current = path.join(tuiRoot(root), "current.json");
    try {
      const parsed = JSON.parse(fs.readFileSync(current, "utf8"));
      if (parsed?.version === version) fs.unlinkSync(current);
    } catch {
      // 指针不存在/坏了不影响卸载。
    }
    return { removed: [version], failed: [] };
  } catch (err) {
    return { removed: [], failed: [{ version, reason: (err as Error).message }] };
  }
}

export function removeAll(root = WEMIND_ROOT): TuiRemoveResult {
  const result: TuiRemoveResult = { removed: [], failed: [] };
  for (const version of listVersions(root).reverse()) {
    const one = remove(version, root);
    result.removed.push(...one.removed);
    result.failed.push(...one.failed);
  }
  try {
    fs.unlinkSync(path.join(tuiRoot(root), "current.json"));
  } catch {
    // 没有指针就不用删。
  }
  return result;
}
