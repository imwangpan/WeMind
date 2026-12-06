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

import { cleanAgentSessions, type CleanupResult } from "./agent-sessions.js";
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
  /** 覆盖模拟账号目录。默认 `<WEMIND_HOME>/sandbox`；自定义路径必须显式 allowUnsafeDataDir。 */
  dataDir?: string;
  /** 允许把数据目录放到 `<WEMIND_HOME>/sandbox*` 之外（会写沙箱标记文件，并拒绝清空非空的无标记目录）。 */
  allowUnsafeDataDir?: boolean;
  /** 从哪个真实账号拷 brain.json；不传就自动找第一个有 brain.json 的。 */
  brainFrom?: string;
  script: SandboxScript;
  /** 软重置：删会话/任务/状态/工作区，保留 brain.json 与账号配置。 */
  /** 保留上一次运行的会话/任务/工作区不清（默认每次都软重置）。 */
  keep?: boolean;
  /** 硬重置：整个模拟账号目录重来（brain.json 也要重拷）。 */
  hard?: boolean;
  /** 把 daemon 的原始输出也打到终端。 */
  verbose?: boolean;
  /** 打开本地 UI API / 控制 MCP 端口（默认开，Agent 才能用控制 MCP；端口随机）。 */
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
  /** 出站媒体条数（图片/文件/视频）；解密校验结果在 transcript 的 media-out 事件里。 */
  mediaOut: number;
  /** daemon 的退出信息；演练结束时还活着就记 null（正常）。 */
  daemonExit: { code: number | null; signal: string | null } | null;
  /** brain.json 是从哪个真实账号抄来的（已存在则为 null）。 */
  brainFrom: string | null;
  scriptName: string;
  /** 收摊时问 Agent 自己删掉的沙箱会话（--keep 时不做）。 */
  sessionCleanup: CleanupResult | null;
}

export async function runSandbox(options: SandboxOptions): Promise<SandboxReport> {
  const repoRoot = options.repoRoot;
  const home =
    options.home ?? process.env.WEMIND_HOME?.trim() ?? path.join(os.homedir(), ".wemind");
  const { dataDir, unsafe } = resolveSandboxDataDir({
    home,
    repoRoot,
    dataDir: options.dataDir,
    allowUnsafe: options.allowUnsafeDataDir === true,
  });
  const script = options.script;
  const log = (text: string): void => console.log(`[sandbox] ${text}`);

  if (options.hard) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } else if (!options.keep) {
    // 默认软重置：只留配置（brain.json / account.json / wechat-settings.json），
    // 会话、任务、工作区、状态一律清掉——否则上一次剧本的对话会被 Agent 当成上下文，
    // 多轮类剧本读起来就串了。`runs/` 保留，它是历次演练的证据。
    for (const name of [
      "state.json",
      "sessions",
      "tasks",
      "tasks.json",
      "task-state.json",
      "task-inbox",
      "task-out",
      "control-inbox",
      "control-out",
      "media",
      "workspace",
      "daemon.log",
      "daemon.pid",
      "brain.pid",
      "brain-runtime.json",
      "brain-sessions.json",
      "session-registry.json",
      "session-cwd.json",
    ]) {
      fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(dataDir, { recursive: true });
  if (unsafe) writeSandboxMarker(dataDir);

  const brainFrom = ensureBrainConfig(dataDir, home, options.brainFrom);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(dataDir, "runs", stamp);
  fs.mkdirSync(runDir, { recursive: true });
  const transcript = new Transcript(path.join(runDir, "transcript.jsonl"));

  let pollWaiters: Array<() => void> = [];
  const emptyPollMs = script.emptyPollMs ?? 18_250;
  const initial = readStateCursor(dataDir);
  const server = new FakeILinkServer({
    botToken: SANDBOX_TOKEN,
    botId: SANDBOX_BOT_ID,
    ownerId: SANDBOX_OWNER,
    emptyPollMs,
    sendLimit: 10,
    initialPos: initial.pos,
    initialCursor: initial.cursor,
    // 就绪信号锁在「长轮询到达」上：这时 daemon 已经启动完，比猜日志文案可靠。
    // 计数由 server.pollCount 提供，所以重启后能拿新的基线再等一次。
    onPollStart: () => {
      const waiters = pollWaiters;
      pollWaiters = [];
      for (const wake of waiters) wake();
    },
    onEvent: (event) => {
      transcript.fromServer(event);
      if (event.kind === "outbound") outboundCount += 1;
      if (options.verbose && event.kind !== "poll")
        console.log(`[ilink] ${event.kind}: ${JSON.stringify(event)}`);
    },
  });
  await server.start();
  // account.json 必须在起 daemon 前写好：daemon 只读这个文件里的 baseUrl。
  writeAccountJson(dataDir, server.baseUrl);
  // 关掉本地端口时得先删掉上一次运行留下的运行时文件：daemon 在 WEMIND_CONTROL_MCP=0 下
  // 不会再写/删它们，agent 会拿着旧 pid 去连一个不存在的端口，回复里就多出「MCP need attention」。
  if (!options.openPorts) {
    for (const name of ["control-mcp.json", "ui.json"]) {
      fs.rmSync(path.join(dataDir, name), { force: true });
    }
  }
  // 每次运行都要有进度输出：长时间零输出会被外层的 worker 看门狗当成卡死杀掉
  // （`packages/wechat-daemon/src/tasks/worker-acp.ts` 的 PROMPT_IDLE_MS 默认 180s）。
  let outboundCount = 0;
  transcript.write("script", { name: script.name ?? "(未命名)", steps: script.steps.length });
  transcript.write("note", {
    text: `模拟账号目录 ${dataDir}；假服务端 ${server.baseUrl}；空闲轮询 ${emptyPollMs}ms`,
  });

  const spawnInput = {
    repoRoot,
    dataDir,
    cdnBaseUrl: server.cdnBaseUrl,
    openPorts: options.openPorts,
    onLine: (line: string, stream: "stdout" | "stderr") => {
      transcript.write("daemon", { stream, line });
      if (options.verbose)
        console.log(stream === "stderr" ? `[daemon:err] ${line}` : `[daemon] ${line}`);
    },
  };
  let daemon = spawnDaemon(spawnInput);
  let exitedEarly: { code: number | null; signal: string | null } | null = null;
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
    log(`等 daemon 接上长轮询（账号目录 ${dataDir}）`);
    await waitForPoll(0, daemon.child);
    log("daemon 已就绪，开始跑剧本");
    await runSteps(script, server, transcript, restartDaemon, {
      log,
      outbound: () => outboundCount,
    });
    log(`剧本跑完，收尾等 ${Math.round((script.settleMs ?? 8000) / 1000)}s`);
    await sleep(script.settleMs ?? 8000);
  } finally {
    // 先看有没有在收摊前自己退出：收摊后 kill 出来的退出码不算「提前退出」。
    exitedEarly = daemon.exitInfo();
    daemon.stop();
    await server.stop();
  }

  // 收摊后清掉 Agent 侧的历史会话：问 Agent 自己（session/list + session/delete），不猜路径。
  // --keep 是要续上一次会话的，删了就没法续，所以跳过。
  let sessionCleanup: CleanupResult | null = null;
  if (!options.keep) {
    sessionCleanup = await cleanAgentSessions({
      repoRoot: options.repoRoot,
      agent: readBrainAgent(dataDir),
      cwd: path.join(dataDir, "workspace", "brain"),
    });
    transcript.write("session-cleanup", { ...sessionCleanup });
    if (!sessionCleanup.supported) {
      log(`Agent（${readBrainAgent(dataDir)}）没声明删除会话的能力，本次跳过清理`);
    } else if (sessionCleanup.error) {
      log(`清理 Agent 会话失败：${sessionCleanup.error}`);
    } else {
      log(`清掉 ${sessionCleanup.deleted} 个 Agent 会话（共列出 ${sessionCleanup.listed} 个）`);
    }
  }

  // 收摊证据：状态文件与出站原文各存一份，异常时只看状态文件也能看出发生了什么。
  const stateFile = path.join(dataDir, "state.json");
  if (fs.existsSync(stateFile)) fs.copyFileSync(stateFile, path.join(runDir, "state.json"));
  const events = readJsonl(transcript.path);
  const outbound = events.filter((e) => e.kind === "outbound").map((e) => String(e.text ?? ""));
  const rejections = events.filter((e) => e.kind === "rejected").map((e) => String(e.reason ?? ""));
  const mediaOut = events.filter((e) => e.kind === "media-out").length;
  const mediaIn = events.filter((e) => e.kind === "media-in").length;
  transcript.write("note", {
    text: `收摊：出站 ${outbound.length} 条，被拒 ${rejections.length} 次，入站媒体 ${mediaIn} 条，出站媒体 ${mediaOut} 条`,
  });
  fs.writeFileSync(path.join(runDir, "outbound.txt"), `${outbound.join("\n---\n")}\n`, "utf-8");
  transcript.close();
  const report: SandboxReport = {
    dataDir,
    runDir,
    transcript: transcript.path,
    outbound,
    rejections,
    mediaOut,
    daemonExit: exitedEarly,
    brainFrom,
    scriptName: script.name ?? "(未命名)",
    sessionCleanup,
  };
  fs.writeFileSync(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf-8",
  );
  return report;
}

/** brain.json 里的 agent 名；文件缺失/损坏时回落 pi（演练台默认拷的就是它）。 */
function readBrainAgent(dataDir: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, "brain.json"), "utf-8")) as {
      agent?: string;
    };
    if (typeof parsed.agent === "string" && parsed.agent.trim()) return parsed.agent.trim();
  } catch {
    /* 缺文件就走兜底 */
  }
  return "pi";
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

/** 沙箱标记文件：自定义目录里必须有它，才允许被清空/重写。 */
const SANDBOX_MARKER = ".wemind-sandbox.json";

/** 路径不存在时取最近一个存在祖先的 realpath，再把尾巴拼回去（防符号链接绕过）。 */
function realPathLoose(target: string): string {
  const abs = path.resolve(target);
  let probe = abs;
  const tail: string[] = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return abs;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  const real = fs.realpathSync.native(probe);
  return tail.length ? path.join(real, ...tail) : real;
}

function writeSandboxMarker(dir: string): void {
  fs.writeFileSync(
    path.join(dir, SANDBOX_MARKER),
    `${JSON.stringify({ tool: "ilink-sandbox", createdAt: new Date().toISOString() }, null, 2)}\n`,
    "utf-8",
  );
}

/**
 * 决定本次演练用哪个数据目录，并挡住「误填真实账号/仓库/家目录」这类会直接删数据的输入。
 *
 * 安全区只有 `<WEMIND_HOME>/sandbox*`；其它路径必须 `--allow-unsafe-data-dir`，
 * 而且目录必须为空或带着沙箱标记文件——不能拿一个碰巧非空的自定义目录开刀。
 */
export function resolveSandboxDataDir(input: {
  home: string;
  repoRoot: string;
  dataDir?: string;
  allowUnsafe: boolean;
}): { dataDir: string; unsafe: boolean } {
  const home = realPathLoose(input.home);
  const repo = realPathLoose(input.repoRoot);
  const target = realPathLoose(input.dataDir ?? path.join(home, "sandbox"));
  const refuse = (why: string): never => {
    throw new Error(`拒绝使用数据目录 ${target}：${why}。演练台会删这个目录里的会话/任务/状态。`);
  };
  if (target === home) refuse("这是 WEMIND_HOME 本身");
  if (target === repo) refuse("这是仓库根目录");
  if (target === path.parse(target).root) refuse("这是盘符根目录");
  if (home.startsWith(target + path.sep)) refuse("它包含 WEMIND_HOME");
  if (repo.startsWith(target + path.sep)) refuse("它包含仓库");
  const registered = Object.keys(readRegistryKeys(home)).map((key) => path.join(home, key));
  if (registered.includes(target)) refuse("这是已登录的真实账号目录");
  const safe =
    path.dirname(target) === home && path.basename(target).toLowerCase().startsWith("sandbox");
  if (safe) return { dataDir: target, unsafe: false };
  if (!input.allowUnsafe) {
    refuse(`只允许 ${path.join(home, "sandbox*")}（确需自定义请加 --allow-unsafe-data-dir）`);
  }
  fs.mkdirSync(target, { recursive: true });
  const marker = path.join(target, SANDBOX_MARKER);
  if (!fs.existsSync(marker)) {
    const entries = fs.readdirSync(target);
    if (entries.length > 0) {
      throw new Error(
        `拒绝清空 ${target}：目录非空且没有沙箱标记 ${SANDBOX_MARKER}。换一个空目录，或确认后手动放一个标记文件。`,
      );
    }
    writeSandboxMarker(target);
  }
  return { dataDir: target, unsafe: true };
}

/** 上一个进程留下的游标（`c<pos>-<盐>`）。沿用它的位置与原文，重启后不会白吃一个 -1。 */
function readStateCursor(dataDir: string): { pos: number; cursor?: string } {
  const file = path.join(dataDir, "state.json");
  if (!fs.existsSync(file)) return { pos: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { updatesBuf?: string };
    const cursor = parsed.updatesBuf ?? "";
    const matched = /^c(\d+)-\d+$/.exec(cursor);
    return matched ? { pos: Number(matched[1]), cursor } : { pos: 0 };
  } catch {
    return { pos: 0 };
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
  cdnBaseUrl: string;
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
    // 收发媒体都走假 CDN（/cdn/upload、/cdn/download），不碰真 CDN。
    WECHAT_CDN_BASE_URL: input.cdnBaseUrl,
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
  progress: { log: (text: string) => void; outbound: () => number },
): Promise<void> {
  const { log, outbound } = progress;
  /** 长时间等待时每 30s 打一行心跳：外层 worker 的看门狗（180s 无输出判卡死）看到输出就不会把这一轮当卡死。
   *  30s 留了 6 倍余量，长等待的日志量只有 15s 的一半。 */
  const pause = async (ms: number): Promise<void> => {
    const slice = 30_000;
    let left = ms;
    while (left > 0) {
      const chunk = Math.min(slice, left);
      await sleep(chunk);
      left -= chunk;
      if (left > 0) log(`… 等待中，还剩 ${Math.ceil(left / 1000)}s（已出站 ${outbound()} 条）`);
    }
  };
  for (const [index, step] of script.steps.entries()) {
    const label = `第 ${index + 1} 步`;
    if ("send" in step) {
      const msg = server.pushInbound(step.send, {
        ...(step.from ? { from: step.from } : {}),
        ...(step.quote ? { quote: step.quote } : {}),
      });
      log(`${label}：发消息「${step.send}」${step.quote ? "（带引用）" : ""}`);
      transcript.write("script", {
        step: label,
        action: "send",
        text: step.send,
        ...(step.quote ? { quote: step.quote } : {}),
        messageId: msg.message_id,
      });
      continue;
    }
    if ("sendMedia" in step) {
      const { kind, file, text, quote } = step.sendMedia;
      const msg = server.pushMedia(kind, {
        ...(file ? { file } : {}),
        ...(text ? { text } : {}),
        ...(quote ? { quote } : {}),
      });
      log(`${label}：发${kind}${text ? ` +「${text}」` : ""}`);
      transcript.write("script", {
        step: label,
        action: "sendMedia",
        mediaKind: kind,
        file: file ?? "(内置夹具)",
        text: text ?? "",
        ...(quote ? { quote } : {}),
        messageId: msg.message_id,
      });
      continue;
    }
    if ("restart" in step) {
      log(`${label}：重启 daemon`);
      transcript.write("script", { step: label, action: "restart" });
      await restartDaemon();
      log(`${label}：daemon 已重新接上长轮询`);
      continue;
    }
    if ("wait" in step) {
      log(`${label}：等 ${Math.round(step.wait / 1000)}s（已出站 ${outbound()} 条）`);
      transcript.write("script", { step: label, action: "wait", ms: step.wait });
      await pause(step.wait);
      continue;
    }
    if ("fault" in step) {
      server.addFault(step.fault, step.times ?? 1);
      log(`${label}：注入故障 ${step.fault}${step.times === undefined ? "" : ` ×${step.times}`}`);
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
      log(`${label}：清掉剩余故障`);
      transcript.write("script", { step: label, action: "clearFaults" });
      continue;
    }
    log(`${label}：${step.note}`);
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
