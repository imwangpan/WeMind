import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { WEMIND_ROOT, accountDir, createLogger } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import { stripVscodeDebugEnv } from "../../shared/debug-env.js";
import { stableExecPath } from "../../shared/launcher-env.js";
import { logLimitsFromEnv, RotatingLog } from "../../shared/io/log-rotate.js";
import {
  commandLines,
  findOtherOurProcess,
  identifyProcess,
  isAlive,
} from "../../shared/process/proc-identity.js";
import { killProcessTrees } from "../../shared/process/kill-tree.js";
import { nextRestartBudget } from "../../cli/watchdog-runner.js";
import { controlMcpEnabled } from "../server/runtime.js";
import { hubDefaultKey } from "./registry.js";
import { hubPortFromEnv, hubStatePath, readHubRuntime, removeHubRuntime } from "./state.js";

const RESTART_DELAY_MS = 5000;
const DEFAULT_MAX_RESTARTS = 50;
const HUB_ALREADY_RUNNING_EXIT_CODE = 75;
/** 内部 hub 子进程与 wrapper 的命令行特征，用于 pid 复用时的身份校验。 */
const HUB_PROCESS_MARKERS = [["control-mcp", "hub", "run"]];
const HUB_WRAPPER_MARKERS = [["_hub-watchdog"]];

function wrapperPidPath(root: string = WEMIND_ROOT): string {
  return path.join(root, "hub-wrapper.pid");
}

function hubLogPath(root: string = WEMIND_ROOT): string {
  return path.join(root, "logs", "control-hub.log");
}

function readPidFile(file: string): number | null {
  try {
    const n = Number.parseInt(fs.readFileSync(file, "utf-8").trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function waitSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

export function isControlHubRunning(root: string = WEMIND_ROOT): boolean {
  const runtime = readHubRuntime(root);
  if (!runtime || !isAlive(runtime.pid)) return false;
  return identifyProcess(runtime.pid, HUB_PROCESS_MARKERS, commandLines([runtime.pid])) === "ours";
}

function cleanEnvForHub(env: NodeJS.ProcessEnv, root?: string): NodeJS.ProcessEnv {
  const next = stripVscodeDebugEnv({ ...env });
  delete next.WECHAT_DATA_DIR;
  delete next.WECHAT_ACCOUNT;
  delete next.WEMIND_CONTROL_RUNTIME;
  delete next.WEMIND_CONTROL_URL;
  delete next.WEMIND_CONTROL_TOKEN;
  // 显式指定 root 时让子进程加载的 WEMIND_ROOT 与调用方一致（apply-orchestrator 等自定义根）。
  if (root) next.WEMIND_HOME = root;
  return next;
}

type LeveledLog = (level: "info" | "warn" | "error" | "debug", ...args: unknown[]) => void;

/**
 * hub 进程本体（`wemind control-mcp hub run`）：启动 HTTP 服务并等信号退出。
 */
export async function runControlHub(): Promise<void> {
  const logger = createLogger("control-hub");
  const log: LeveledLog = (level, ...args) => {
    if (level === "debug") logger.debug(...args);
    else if (level === "warn") logger.warn(...args);
    else if (level === "error") logger.error(...args);
    else logger.info(...args);
  };
  if (!controlMcpEnabled()) {
    log("info", "control hub disabled by WEMIND_CONTROL_MCP=0");
    return;
  }
  if (isControlHubRunning()) {
    log("info", "control hub already running; this instance exits");
    process.exitCode = HUB_ALREADY_RUNNING_EXIT_CODE;
    return;
  }
  const { startControlHubServer } = await import("./service.js");
  let handle;
  try {
    handle = await startControlHubServer({ version: CLI_VERSION, log });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/EADDRINUSE/i.test(message)) {
      const port = hubPortFromEnv();
      log(
        "error",
        `控制 MCP hub 端口 ${port} 已被占用，无法启动。请关闭占用该端口的程序，或设置 WEMIND_CONTROL_HUB_PORT 换端口。`,
      );
      process.exitCode = HUB_ALREADY_RUNNING_EXIT_CODE;
      return;
    }
    throw e;
  }
  log("info", `control hub started ${handle.runtime.url} pid=${process.pid}`);
  let closing = false;
  await new Promise<void>((resolve) => {
    const shutdown = (signal: string): void => {
      if (closing) return;
      closing = true;
      log("info", `control hub received ${signal}, shutting down`);
      resolve();
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
  });
  await handle.close();
  log("info", "control hub stopped");
}

/** wrapper 循环数字符串日志（与 daemon wrapper 的格式对齐）。 */
function hubWrapperLine(level: "INFO" | "WARN" | "ERROR", text: string): string {
  return `[wemind/control-hub/wrapper][${level}] ${new Date().toISOString()} ${text}`;
}

/**
 * hub 的 watchdog wrapper（`wemind _hub-watchdog`）：单实例守卫 → 循环拉起 hub 子进程、崩溃 5s 重拉。
 */
export async function runHubWatchdog(): Promise<void> {
  fs.mkdirSync(path.join(WEMIND_ROOT, "logs"), { recursive: true });
  const pidFile = wrapperPidPath();
  const other = findOtherOurProcess(readPidFile(pidFile), process.pid, HUB_WRAPPER_MARKERS);
  if (other.pid || other.unknown) {
    const rotator = new RotatingLog(hubLogPath(), logLimitsFromEnv());
    rotator.writeLine(
      hubWrapperLine(
        "WARN",
        other.pid
          ? `已有 hub wrapper 在跑（pid=${other.pid}），本次退出`
          : "无法确认旧 hub wrapper 身份，本次退出",
      ),
    );
    // 与端口冲突同一个退出码：调用方据此知道是并发竞争，继续等已有 hub 就绪。
    process.exitCode = HUB_ALREADY_RUNNING_EXIT_CODE;
    return;
  }
  fs.writeFileSync(pidFile, String(process.pid), "ascii");
  const cleanup = () => {
    try {
      if (readPidFile(pidFile) === process.pid) fs.unlinkSync(pidFile);
    } catch {
      /* ignore */
    }
  };
  let currentChild: ChildProcess | null = null;
  let exiting = false;
  const shutdown = (): void => {
    if (exiting) return;
    exiting = true;
    const pid = currentChild?.pid;
    if (pid) {
      try {
        killProcessTrees([pid]);
      } catch {
        /* best-effort */
      }
    }
    cleanup();
    process.exit(0);
  };
  process.on("exit", cleanup);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const rotator = new RotatingLog(hubLogPath(), logLimitsFromEnv());
  const nodePath = stableExecPath(process.execPath);
  const cliPath = stableExecPath(process.argv[1] ?? "");
  const maxRestarts =
    Number(process.env.WEMIND_MAX_RESTARTS) > 0
      ? Number(process.env.WEMIND_MAX_RESTARTS)
      : DEFAULT_MAX_RESTARTS;
  let crashes = 0;
  for (;;) {
    const startedAt = Date.now();
    rotator.writeLine(hubWrapperLine("INFO", `start control hub ${new Date().toISOString()}`));
    const child: ChildProcess = spawn(nodePath, [cliPath, "control-mcp", "hub", "run"], {
      env: cleanEnvForHub(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    currentChild = child;
    child.stdout?.on("data", (chunk: Buffer) => rotator.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => rotator.write(chunk));
    const code = await new Promise<number>((resolve) => {
      let exitCode = -1;
      child.on("exit", (c) => {
        exitCode = c ?? -1;
      });
      child.on("close", () => resolve(exitCode));
      child.on("error", () => resolve(-1));
    });
    currentChild = null;
    if (code === HUB_ALREADY_RUNNING_EXIT_CODE) {
      rotator.writeLine(
        hubWrapperLine("WARN", `hub 已在运行、端口冲突或被禁用（exit ${code}），wrapper 退出`),
      );
      return;
    }
    const plan = nextRestartBudget(crashes, Date.now() - startedAt, maxRestarts);
    crashes = plan.crashes;
    if (plan.stop) {
      rotator.writeLine(
        hubWrapperLine("ERROR", `连续崩溃 ${crashes} 次（上限 ${maxRestarts}），停止自动重启`),
      );
      return;
    }
    rotator.writeLine(hubWrapperLine("WARN", `control hub exited (code=${code}), restart in 5s`));
    await new Promise((r) => setTimeout(r, RESTART_DELAY_MS));
  }
}

export type EnsureControlHubResult = {
  ok: boolean;
  already?: boolean;
  disabled?: boolean;
  msg: string;
};

/**
 * 确保全局 hub 在运行（幂等）。sync 供 CLI 与启动链路调用；失败只返回错误，不抛。
 */
type HubSpawn = {
  child: ChildProcess;
  error: () => Error | undefined;
  exitCode: () => number | null | undefined;
};

function spawnHubWrapper(cliPath: string, root: string): HubSpawn {
  const child = spawn(
    stableExecPath(process.execPath),
    [stableExecPath(cliPath), "_hub-watchdog"],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: cleanEnvForHub(process.env, root),
    },
  );
  let spawnError: Error | undefined;
  let exitCode: number | null | undefined;
  child.once("error", (e) => {
    spawnError = e;
  });
  child.once("exit", (code) => {
    exitCode = code;
  });
  child.unref();
  return { child, error: () => spawnError, exitCode: () => exitCode };
}

export function ensureControlHub(
  opts: { cliPath?: string; timeoutMs?: number; wait?: (ms: number) => void; root?: string } = {},
): EnsureControlHubResult {
  const root = opts.root ?? WEMIND_ROOT;
  if (!controlMcpEnabled()) {
    return {
      ok: true,
      disabled: true,
      msg: "控制 MCP 已被 WEMIND_CONTROL_MCP=0 禁用，未启动 hub。",
    };
  }
  if (isControlHubRunning(root)) {
    return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
  }
  const cliPath = opts.cliPath ?? process.argv[1] ?? "";
  if (!fs.existsSync(cliPath)) {
    return { ok: false, msg: `找不到 CLI 入口 ${cliPath}，无法启动控制 MCP hub。` };
  }
  const { child, error, exitCode } = spawnHubWrapper(cliPath, root);
  const wait = opts.wait ?? waitSync;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isAlive(child.pid) && isControlHubRunning(root)) {
      return { ok: true, msg: "控制 MCP hub 已启动。" };
    }
    if (error() || !child.pid) break;
    const code = exitCode();
    if (code !== undefined && code !== HUB_ALREADY_RUNNING_EXIT_CODE) break;
    if (isControlHubRunning(root)) {
      return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
    }
    if (Date.now() >= deadline) break;
    wait(100);
  }
  // 并发启动时竞争失败方会立刻退出（exit 75）；只要此时已有别的 hub 在跑就算成功。
  if (isControlHubRunning(root)) {
    return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
  }
  const spawnError = error();
  if (spawnError) return { ok: false, msg: `没能启动控制 MCP hub：${spawnError.message}` };
  return {
    ok: false,
    msg: `已发出控制 MCP hub 启动命令，但 ${Math.ceil(timeoutMs / 1000)} 秒内未就绪；日志：${hubLogPath(root)}`,
  };
}

/** 异步版：不阻塞 daemon 启动链路，供 boot 调用。 */
export async function ensureControlHubAsync(
  opts: { cliPath?: string; timeoutMs?: number; root?: string } = {},
): Promise<EnsureControlHubResult> {
  const root = opts.root ?? WEMIND_ROOT;
  if (!controlMcpEnabled()) {
    return {
      ok: true,
      disabled: true,
      msg: "控制 MCP 已被 WEMIND_CONTROL_MCP=0 禁用，未启动 hub。",
    };
  }
  if (isControlHubRunning(root)) {
    return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
  }
  const cliPath = opts.cliPath ?? process.argv[1] ?? "";
  if (!fs.existsSync(cliPath)) {
    return { ok: false, msg: `找不到 CLI 入口 ${cliPath}，无法启动控制 MCP hub。` };
  }
  const { child, error, exitCode } = spawnHubWrapper(cliPath, root);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (isAlive(child.pid) && isControlHubRunning(root)) {
      return { ok: true, msg: "控制 MCP hub 已启动。" };
    }
    if (error() || !child.pid) break;
    const code = exitCode();
    if (code !== undefined && code !== HUB_ALREADY_RUNNING_EXIT_CODE) break;
    if (isControlHubRunning(root)) {
      return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isControlHubRunning(root)) {
    return { ok: true, already: true, msg: "控制 MCP hub 已在运行。" };
  }
  const spawnError = error();
  if (spawnError) return { ok: false, msg: `没能启动控制 MCP hub：${spawnError.message}` };
  return {
    ok: false,
    msg: `已发出控制 MCP hub 启动命令，但 ${Math.ceil(timeoutMs / 1000)} 秒内未就绪；日志：${hubLogPath(root)}`,
  };
}

export type HubStatus = {
  running: boolean;
  pid: number;
  url: string;
  port: number;
  version: string;
  defaultAccount: string | null;
  root: string;
};

export function controlHubStatus(root: string = WEMIND_ROOT): HubStatus {
  const runtime = readHubRuntime(root);
  const running = isControlHubRunning(root);
  return {
    running,
    pid: runtime?.pid ?? 0,
    url: runtime?.url ?? "",
    port: runtime?.port ?? hubPortFromEnv(),
    version: runtime?.version ?? "",
    defaultAccount: hubDefaultKey(root) ?? null,
    root,
  };
}

export function stopControlHub(root: string = WEMIND_ROOT): { ok: boolean; msg: string } {
  const candidates: Array<{ pid: number | null; name: string; markers: string[][] }> = [
    { pid: readPidFile(wrapperPidPath(root)), name: "hub wrapper", markers: HUB_WRAPPER_MARKERS },
    { pid: readHubRuntime(root)?.pid ?? null, name: "hub", markers: HUB_PROCESS_MARKERS },
  ];
  const query = commandLines(candidates.map((c) => c.pid));
  const toKill: number[] = [];
  for (const c of candidates) {
    if (!c.pid || !isAlive(c.pid)) continue;
    if (identifyProcess(c.pid, c.markers, query) === "ours") toKill.push(c.pid);
  }
  if (!toKill.length) {
    try {
      fs.unlinkSync(wrapperPidPath(root));
    } catch {
      /* ignore */
    }
    removeHubRuntime(root);
    return { ok: true, msg: "控制 MCP hub 未在运行。" };
  }
  killProcessTrees(toKill);
  const survivors = toKill.filter((pid) => isAlive(pid));
  if (survivors.length) {
    return { ok: false, msg: `控制 MCP hub 未能停止（pid ${survivors.join("、")} 仍存活）。` };
  }
  try {
    fs.unlinkSync(wrapperPidPath(root));
  } catch {
    /* ignore */
  }
  removeHubRuntime(root);
  return { ok: true, msg: "控制 MCP hub 已停止。" };
}

export function restartControlHub(root: string = WEMIND_ROOT): string {
  const stopped = stopControlHub(root);
  if (!stopped.ok) return stopped.msg;
  const r = ensureControlHub({ root });
  return `${stopped.msg}${r.msg}`;
}

export {
  HUB_PROCESS_MARKERS,
  HUB_WRAPPER_MARKERS,
  HUB_ALREADY_RUNNING_EXIT_CODE,
  hubStatePath,
  accountDir,
};
