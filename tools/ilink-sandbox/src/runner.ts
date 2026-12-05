/**
 * 演练台的编排：准备模拟账号 → 起假服务端 → spawn 真 daemon → 放剧本 → 收摊。
 *
 * 这里刻意不走 `wemind start`：那个入口会把 `WECHAT_DATA_DIR` 丢掉（shared/launcher-env.ts），
 * 还会自动重启进程，让「重启后自愈」之类的剧本失真。所以直接 `node --import tsx cli.ts daemon`。
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FakeILinkServer, type SandboxEvent } from "./server.js";
import type { SandboxScript } from "./script.js";
import { Transcript } from "./transcript.js";

/** 模拟账号的固定身份：owner 同时也是入站消息的发送者，这样 allowFrom 天然放行。 */
const SANDBOX_OWNER = "sandbox-owner@im.wechat";
const SANDBOX_BOT_ID = "sandbox-bot";
const SANDBOX_TOKEN = "sandbox-bot-token";

export interface SandboxOptions {
  /** 仓库根目录（从 src/ 往上三层）。 */
  repoRoot: string;
  /** WEMIND_HOME；模拟账号就放在它下面的 sandbox/。 */
  home?: string;
  /** 覆盖模拟账号目录。 */
  dataDir?: string;
  /** 从哪个真实账号拷 brain.json；不传就自动找第一个有 brain.json 的。 */
  brainFrom?: string;
  script: SandboxScript;
  /** 软重置：删会话/任务/状态/工作区，保留 brain.json 与账号配置。 */
  reset?: boolean;
  /** 硬重置：整个模拟账号目录重来（brain.json 也要重拷）。 */
  hard?: boolean;
  /** 把 daemon 的原始输出也打到终端。 */
  verbose?: boolean;
  /** 打开本地 UI API / 控制 MCP 端口（默认关，避免和真账号抢端口）。 */
  openPorts?: boolean;
}

export interface SandboxReport {
  dataDir: string;
  runDir: string;
  transcript: string;
  /** 出站消息原文，按顺序。 */
  outbound: string[];
  /** 假服务端拒绝过什么（-2 / -14 / -1 / 500）。 */
  rejections: string[];
  /** daemon 的退出信息；演练结束时还活着就记 null（正常）。 */
  daemonExit: { code: number | null; signal: string | null } | null;
  /** brain.json 是从哪个真实账号抄来的（已存在则为 null）。 */
  brainFrom: string | null;
  scriptName: string;
}

export async function runSandbox(options: SandboxOptions): Promise<SandboxReport> {
  const repoRoot = options.repoRoot;
  const home =
    options.home ?? process.env.WEMIND_HOME?.trim() ?? path.join(os.homedir(), ".wemind");
  const dataDir = options.dataDir ?? path.join(home, "sandbox");
  const script = options.script;

  if (options.hard) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } else if (options.reset) {
    for (const name of [
      "state.json",
      "sessions",
      "tasks",
      "workspace",
      "daemon.log",
      "daemon.pid",
      "runs",
    ]) {
      fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(dataDir, { recursive: true });

  const brainFrom = ensureBrainConfig(dataDir, home, options.brainFrom);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(dataDir, "runs", stamp);
  fs.mkdirSync(runDir, { recursive: true });
  const transcript = new Transcript(path.join(runDir, "transcript.jsonl"));

  let pollWaiters: Array<() => void> = [];
  const emptyPollMs = script.emptyPollMs ?? 18_250;
  const server = new FakeILinkServer({
    botToken: SANDBOX_TOKEN,
    botId: SANDBOX_BOT_ID,
    ownerId: SANDBOX_OWNER,
    emptyPollMs,
    sendLimit: 10,
    initialPos: readStateCursor(dataDir),
    // 就绪信号锁在「长轮询到达」上：这时 daemon 已经启动完，比猜日志文案可靠。
    // 计数由 server.pollCount 提供，所以重启后能拿新的基线再等一次。
    onPollStart: () => {
      const waiters = pollWaiters;
      pollWaiters = [];
      for (const wake of waiters) wake();
    },
    onEvent: (event) => {
      transcript.fromServer(event);
      if (options.verbose && event.kind !== "poll")
        console.log(`[ilink] ${event.kind}: ${JSON.stringify(event)}`);
    },
  });
  await server.start();
  // account.json 必须在起 daemon 前写好：daemon 只读这个文件里的 baseUrl。
  writeAccountJson(dataDir, server.baseUrl);
  transcript.write("script", { name: script.name ?? "(未命名)", steps: script.steps.length });
  transcript.write("note", {
    text: `模拟账号目录 ${dataDir}；假服务端 ${server.baseUrl}；空闲轮询 ${emptyPollMs}ms`,
  });

  const spawnInput = {
    repoRoot,
    dataDir,
    openPorts: options.openPorts,
    onLine: (line: string, stream: "stdout" | "stderr") => {
      transcript.write("daemon", { stream, line });
      if (options.verbose)
        console.log(stream === "stderr" ? `[daemon:err] ${line}` : `[daemon] ${line}`);
    },
  };
  let daemon = spawnDaemon(spawnInput);
  /** 等到「比 baseline 更新的长轮询」到达，就认为新拉起的 daemon 已经接上了。 */
  const waitForPoll = (baseline: number, child: ChildProcess): Promise<void> => {
    if (server.pollCount > baseline) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error("30s 内没等到 daemon 的长轮询：daemon 没起来？加 --verbose 看输出。")),
        30_000,
      );
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `daemon 启动后立刻退出（code=${String(code)}）：看 ${transcript.path} 里的 daemon 行`,
          ),
        );
      });
      pollWaiters.push(() => {
        if (server.pollCount <= baseline) return;
        clearTimeout(timer);
        resolve();
      });
    });
  };
  // 重启用于「同一个账号目录再走一遍启动」：验证游标/去重/暂停状态重启后的行为。
  const restartDaemon = async (): Promise<void> => {
    daemon.stop();
    // 等旧进程的请求收尾，免得它的长轮询被当成新进程的就绪信号。
    await sleep(500);
    const baseline = server.pollCount;
    daemon = spawnDaemon(spawnInput);
    await waitForPoll(baseline, daemon.child);
  };
  try {
    // 基线取 0：起 daemon 之后的第一条长轮询就算就绪。
    await waitForPoll(0, daemon.child);
    await runSteps(script, server, transcript, restartDaemon);
    await sleep(script.settleMs ?? 8000);
  } finally {
    daemon.stop();
    await server.stop();
  }

  // 收摊证据：状态文件与出站原文各存一份，异常时只看状态文件也能看出发生了什么。
  const stateFile = path.join(dataDir, "state.json");
  if (fs.existsSync(stateFile)) fs.copyFileSync(stateFile, path.join(runDir, "state.json"));
  const events = readJsonl(transcript.path);
  const outbound = events.filter((e) => e.kind === "outbound").map((e) => String(e.text ?? ""));
  const rejections = events.filter((e) => e.kind === "rejected").map((e) => String(e.reason ?? ""));
  transcript.write("note", {
    text: `收摊：出站 ${outbound.length} 条，被拒 ${rejections.length} 次`,
  });
  fs.writeFileSync(path.join(runDir, "outbound.txt"), `${outbound.join("\n---\n")}\n`, "utf-8");
  transcript.close();
  const report: SandboxReport = {
    dataDir,
    runDir,
    transcript: transcript.path,
    outbound,
    rejections,
    daemonExit: daemon.exitInfo(),
    brainFrom,
    scriptName: script.name ?? "(未命名)",
  };
  fs.writeFileSync(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf-8",
  );
  return report;
}

function writeAccountJson(dataDir: string, baseUrl: string): void {
  fs.writeFileSync(
    path.join(dataDir, "account.json"),
    `${JSON.stringify(
      {
        botToken: SANDBOX_TOKEN,
        botId: SANDBOX_BOT_ID,
        userId: SANDBOX_OWNER,
        baseUrl,
        savedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
}

/** brain.json 决定用哪个 Agent；缺失就抄一个真实账号的（已确认：首次创建从真账号拷）。 */
function ensureBrainConfig(dataDir: string, home: string, brainFrom?: string): string | null {
  const target = path.join(dataDir, "brain.json");
  if (fs.existsSync(target)) return null;
  const candidates = brainFrom
    ? [brainFrom]
    : Object.keys(readRegistryKeys(home)).filter((key) =>
        fs.existsSync(path.join(home, key, "brain.json")),
      );
  for (const key of candidates) {
    const source = path.join(home, key, "brain.json");
    if (!fs.existsSync(source)) throw new Error(`brain.json 源不存在：${source}`);
    fs.copyFileSync(source, target);
    return key;
  }
  throw new Error(
    `找不到可用的 brain.json（${target}）。先用 wemind brain 配一个真实账号，或用 --brain-from <账号key> 指定。`,
  );
}

/** 上一个进程留下的游标（`c<pos>-<盐>`）。沿用它的位置，重启后不会白吃一个 -1。 */
function readStateCursor(dataDir: string): number {
  const file = path.join(dataDir, "state.json");
  if (!fs.existsSync(file)) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { updatesBuf?: string };
    const matched = /^c(\d+)-\d+$/.exec(parsed.updatesBuf ?? "");
    return matched ? Number(matched[1]) : 0;
  } catch {
    return 0;
  }
}

function readRegistryKeys(home: string): Record<string, unknown> {
  const file = path.join(home, "accounts.json");
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      accounts?: Record<string, unknown>;
    };
    return parsed.accounts ?? {};
  } catch {
    return {};
  }
}

interface DaemonHandle {
  child: ChildProcess;
  stop: () => void;
  exitInfo: () => { code: number | null; signal: string | null } | null;
}

function spawnDaemon(input: {
  repoRoot: string;
  dataDir: string;
  openPorts?: boolean;
  onLine: (line: string, stream: "stdout" | "stderr") => void;
}): DaemonHandle {
  const cli = path.join(input.repoRoot, "packages/wechat-daemon/src/cli.ts");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // 继承来的 NODE_OPTIONS 会带别的 --import，打乱 tsx 的加载。
    NODE_OPTIONS: "",
    WECHAT_DATA_DIR: input.dataDir,
    WECHAT_ACCOUNT: path.basename(input.dataDir),
    WECHAT_OWNER_ID: SANDBOX_OWNER,
    WECHAT_CONSEC_SEND_LIMIT: "10",
  };
  if (input.openPorts) {
    // 想让 UI API / 控制 MCP 也起来时，把继承来的关闭开关摘掉即可。
    delete env.WEMIND_UI;
    delete env.WEMIND_CONTROL_MCP;
  } else {
    env.WEMIND_UI = "0";
    env.WEMIND_CONTROL_MCP = "0";
  }
  const child = spawn(process.execPath, ["--import", "tsx", cli, "daemon"], {
    cwd: input.repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exit: { code: number | null; signal: string | null } | null = null;
  child.on("exit", (code, signal) => {
    exit = { code, signal };
  });
  const handle: DaemonHandle = {
    child,
    stop: () => killTree(child),
    exitInfo: () => exit,
  };
  for (const [stream, readable] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    if (!readable) continue;
    let rest = "";
    readable.setEncoding("utf-8");
    readable.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) input.onLine(stripAnsi(line), stream);
    });
    readable.on("end", () => {
      if (rest) input.onLine(stripAnsi(rest), stream);
      rest = "";
    });
  }
  return handle;
}

async function runSteps(
  script: SandboxScript,
  server: FakeILinkServer,
  transcript: Transcript,
  restartDaemon: () => Promise<void>,
): Promise<void> {
  for (const [index, step] of script.steps.entries()) {
    const label = `第 ${index + 1} 步`;
    if ("send" in step) {
      const msg = server.pushInbound(step.send, step.from ? { from: step.from } : {});
      transcript.write("script", {
        step: label,
        action: "send",
        text: step.send,
        messageId: msg.message_id,
      });
      continue;
    }
    if ("restart" in step) {
      transcript.write("script", { step: label, action: "restart" });
      await restartDaemon();
      continue;
    }
    if ("wait" in step) {
      transcript.write("script", { step: label, action: "wait", ms: step.wait });
      await sleep(step.wait);
      continue;
    }
    if ("fault" in step) {
      server.addFault(step.fault, step.times ?? 1);
      transcript.write("script", {
        step: label,
        action: "fault",
        fault: step.fault,
        times: step.times ?? 1,
      });
      continue;
    }
    if ("clearFaults" in step) {
      server.clearFaults();
      transcript.write("script", { step: label, action: "clearFaults" });
      continue;
    }
    transcript.write("script", { step: label, action: "note", text: step.note });
  }
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, "utf-8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  child.kill("SIGTERM");
}

// 用 RegExp 构造避开 no-control-regex 误报（ESC 字符没法写成可读字面量）。
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type { SandboxEvent };
