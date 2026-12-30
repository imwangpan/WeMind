import path from "node:path";

import { createLogger, DATA_DIR } from "@wemind/wechat-ilink-core";
import {
  activeMcpServers,
  brainAccountKey,
  ensureBrainHome,
  nativeMcpServers,
  warnForbiddenNativeMcp,
} from "../agents/managed/mcp-brain.js";
import { agentRuntime } from "../agents/config/runtime.js";
import {
  configDirectControlHint,
  controlToolsAvailability,
  mediaReplyHint,
} from "../agents/managed/control-availability.js";
import { configFingerprint } from "../agents/config/config-fingerprint.js";
import { formatMcpPerf, mcpPerfWarnings } from "../agents/config/mcp-perf.js";
import { getSessionCwd, setSessionCwd, usableSessionCwd } from "../agents/config/session-cwd.js";
import { clearReloadPending, markReloadPending } from "../agents/config/home-mode.js";
import { getAgent } from "../agents/agent-slot.js";
import { acpArgsHint, agentEnv, prepareAgent, type ResolvedAgent } from "../agents/brain-agents.js";
import { pidRecordOf, writePidRecords } from "../shared/process/pid-record.js";
import { cliCommand } from "../cli/cli-invocation.js";
import {
  backupCorruptSessionMap,
  brainSessionMapPath,
  normalizeSessionMap,
  readSessionMapStrict,
  sessionKey,
  touchSessionMapEntry,
  writeSessionMap,
} from "../sessions/session-map.js";
import { ensureEntry, markUsed, titleOf, touchEntry } from "../sessions/session-registry.js";
import { stripHandoffPrefix } from "../sessions/handoff.js";
import { updateRuleHint } from "../shared/update-rule.js";
import { applyMediaToPrompt } from "./prompt-media.js";
import { buildMemoryCard } from "../memory/inject.js";
import { projectScopeFromCwd } from "../memory/scope.js";
import {
  applyAcpModel,
  applyAcpSessionMode,
  availableAcpModes,
  acpTurnFirstFrameMs,
  acpTurnChunks,
  acpTurnEmpty,
  acpTurnText,
  acpStopReason,
  beginAcpTurn,
  clearAcpTurn,
  noteAcpStartupInfo,
  drainAcpReplay,
  endAcpTurn,
  failPending,
  handleAcpFrame,
  isExplicitAcpError,
  isPromptStall,
  isUserStop,
  TurnStoppedError,
  newTurnState,
  promptAcp,
  requestAcp,
  writeRequestFrame,
  type AcpHost,
  type AcpPending,
  type AcpProgressEvent,
  type AcpUsage,
} from "./protocol/acp-connection.js";
import { AcpProcess } from "./protocol/acp-process.js";
import { StderrTailer } from "./protocol/stderr-tail.js";
import {
  steerAcpSession,
  steeringCapableOf,
  steerOutcomeOf,
  type SteerOutcome,
} from "./protocol/steering.js";
export { steeringCapableOf, steerOutcomeOf, type SteerOutcome };
const log = createLogger("wechat-daemon/acp");

/**
 * 连接级失败（超时 / 无进程 / 写帧失败）后进程状态不可信，必须 reset 重建；
 * agent 明确回的带 code 的 JSON-RPC error 只代表这次请求被拒，进程还能用。
 */
function resetOnConnectionError(e: unknown, where: string): void {
  if (isExplicitAcpError(e)) return;
  log.warn(`${where} FAIL (${String(e)}) -> rebuild`);
  reset();
}

/**
 * ACP 大脑：维护一个常驻的 ACP agent 进程（JSON-RPC over stdio，换行分隔）。
 * 通过标准 ACP 协议驱动，agent 可配置（默认 kiro-cli，见 brain-agents.ts），任意兼容 ACP 的 CLI 均可接入。
 * - 每用户一个 ACP session（原生多轮记忆）；session 映射持久化到磁盘。
 * - 自愈：session/prompt 超时/失败 → 杀进程重建；重建后用 session/load 恢复上下文。
 * - 诊断日志（统一走 `createLogger("wechat-daemon/acp")`，格式 `[wemind/wechat-daemon/acp][INFO|WARN|ERROR] …`，全部 stderr、进 daemon.log）：发出请求、收帧、超时时已收 chunk 数与最后收帧时间差；`spawn`/`initialized`/`session/new`/`prompt ok` 等帧级关键线索归 INFO（排障必须可见），失败与自愈归 WARN/ERROR。
 * `direct`（默认）直接用 Agent 真实 home；`managed` 才跑在 brain 副本目录下（默认空 MCP），通过 agent 配置的环境变量把该目录传给 agent。
 * 协议细节（帧处理、请求/回合超时、模型与模式、回放静默）与 worker 共用 `acp-connection.ts`；本模块只保留常驻单例与会话持久化。
 *
 * **agent 显式传参**：本模块不再持有「当前 agent」常量（改造前是 import 时解析的 `AGENT`，
 * 于是热切换只能重启整个 daemon）。入口 `askBrain`/`newSession` 取一次槽位（`getAgent("brain")`），
 * 之后 `ensureProcess(ag)` / `ensureSession(ag,…)` / `applyAcpModel(host, ag, …)` / `promptAcp(host, …)` 一路显式传下去——
 * 过程内不再读槽位，「握手到一半被换掉 agent」在结构上不可能发生（不需要锁）。
 */

const REQ_TIMEOUT = 30_000; // initialize / session/new / session/load
const PROMPT_IDLE_MS = Number(process.env.WECHAT_BRAIN_IDLE_MS) || 120_000; // 多久没收到任何帧才算"卡死"。重任务单次慢抓取可静默较久（直连 kiro-cli 无此限制），放宽到 2min 兜底真死
/** 单回合报警阈值 15min（**不再杀进程**，只在对话里发一条「结果还没出来，还在跑」）。实测重任务(联网核实)需 ~6.5min；
 *  同一个数也当空闲预算天花板。卡死由 idle/首帧超时兜底。 */
export const BRAIN_ALARM_MS = Number(process.env.WECHAT_BRAIN_CAP_MS) || 900_000;
// 在途工具没声明 timeout 时的空闲预算（读文件/抓网页这类）：比固定 2min 宽松，但最终仍被 BRAIN_ALARM_MS 夹住。
const PROMPT_TOOL_IDLE_MS = Number(process.env.WEMIND_TOOL_IDLE_MS) || 300_000;
// 超预算先警告，再给一格宽限才判死——留出「工具刚好在收尾」的余量。
const PROMPT_GRACE_MS = Number(process.env.WEMIND_PROMPT_GRACE_MS) || 60_000;
const BRAIN_PID_FILE = path.join(DATA_DIR, "brain.pid"); // 身份记录（JSON，见 pid-record.ts）；跨入口用同一文件名

/**
 * 每会话首轮注入一次的系统提示。
 * 自助接入入口与更新规则只在这里出现一次：不做每轮注入，也不往 agent 的技能目录塞文件（direct 下那会破坏“不写 agent 目录”的边界）。
 */
export function brainSystemHint(cli: string = "wemind", mediaHint?: string): string {
  const media =
    mediaHint ??
    mediaReplyHint(
      { role: "brain", available: true, via: "acp", reason: "acp-session" },
      "当前 Agent",
    );
  return (
    "（系统提示：你正在通过微信和用户对话。" +
    media +
    " 其余正常用文字/Markdown 回复。如果工具列表里有 `wemind_memory_*`：用户问是否记得、查看偏好或项目背景时先用 `wemind_memory_search`/`wemind_memory_list`；导出记忆用 `wemind_memory_export` 再用 `wemind_attach_file` 发文件；只有用户明确要求记住或忘记时才用 `wemind_memory_save`/`wemind_memory_forget`。如果用户想接入新的 ACP agent，先运行 `" +
    cli +
    " agent guide` 取本机接入指南；不要凭记忆猜字段。如果工具列表里有 `wemind_control`：遇到复杂或耗时的任务，用 `wemind_task_dispatch` 直接派给后台 worker（用 `context` 带上它需要的少量聊天背景），不要为了等它而停止对话；派发后继续和用户聊。WeMind 后台任务会跨对话存在、出现在任务列表里并带 #N，还有 10 秒拒绝窗；如果你自带当前回合的临时子任务/子代理能力，那只属于当前回合，不要把它说成 WeMind 的 #N 任务，也不要混用两者的编号。派发后 10 秒内用户回「拒绝」，系统会取消这条任务并让你在当前对话接着做；同一件事不要重复派发。工具结果里 `MUST_SEND_VERBATIM:` 标记下方那段要原样放进最终回复，保留 #N 和拒绝规则，可以前后加自己的话，但不要发送标记行；daemon 不会再单独发一条派发通知。此提示只出现一次，无需理会本句。）\n\n" +
    updateRuleHint(cli)
  );
}

/** 首帧超时：env 覆盖 > 配置覆盖（DSH 实测首帧 1–4s，兜底 60s）> 默认 25s。
 *  按 agent 算而不是模块常量——热切换后新 agent 的启动快慢与旧的不同。 */
function firstFrameMs(ag: ResolvedAgent): number {
  return Number(process.env.WECHAT_BRAIN_FIRST_FRAME_MS) || ag.firstFrameMs || 25_000;
}

let brainProcess: AcpProcess | null = null;
let initialized = false;
// 当前 agent 是否支持 ACP 的会话插话扩展（`initialize._meta.steering.supported`）。
// 支持 → 回合中的新消息用 `_session/steering` 注入；不支持（pi-acp 0.0.34）→ 退回排队。
let steeringCapable = false;
let configFp = "";
let idCounter = 0;
const pending = new Map<number, AcpPending>();
const userSessions = new Map<string, string>(); // 本进程已建立的 session
// 每个 sessionId 最近一次 agent 自报的用量（`usage_update`）：`session/new` 之后推的帧也算，所以按会话记。
const sessionUsage = new Map<string, AcpUsage>();
// 会话建立耗时按 sessionId 记，供 prompt 日志带出 mcpCount；进程重建后清空（下次建立会重新记）。
const sessionPerf = new Map<string, { mcpCount: number; sessionNewMs: number }>();
const turn = newTurnState(); // 当前回合的拼接缓冲与进度状态
const rpcState = { lastFrameAt: 0, frameSeq: 0 }; // 最近收帧时间 + 累计序号（首帧/回放判定）
// 已发过媒体提示的 session → 当时的工具可达模式；模式变化时补发一次简短更新。
const hintedSessions = new Map<string, "mcp" | "unavailable">();
// 记忆卡已注入到的 sessionId → cwd key；新会话或 cwd 变化时重新注入。
const memoryCardSessions = new Map<string, string>();
type ProgressEvent = AcpProgressEvent;

const host: AcpHost = {
  pending,
  turn,
  state: rpcState,
  hasProcess: () => !!brainProcess,
  noProcessMessage: "no acp process",
  nextId: () => ++idCounter,
  write: (payload) => {
    const proc = brainProcess;
    if (!proc) return;
    writeRequestFrame(proc, payload, pending, (error) =>
      log.warn(`写入 ACP 帧失败：${error.message}`),
    );
  },
  log: (message, level) =>
    level === "error"
      ? log.error(message)
      : level === "warn"
        ? log.warn(message)
        : log.info(message),
  onUsage: (sessionId, usage) => sessionUsage.set(sessionId, usage),
};

// ---- 并发门（切脑用）----
// 一回合是一段长异步（可能几分钟）：热切换必须先**等在跑的回合结束**，绝不在整回合上持锁。
// 反过来，切换期间新回合要在门口等（有界），否则会与启动新大脑时**双起进程**（后台守护进程/重试也走这条路）。
let turnDepth = 0; // 已入队/正在跑的 ACP 操作数（提问 / 新建会话 / 恢复会话）
// 正在跑回合的停止控制器与所属用户：只覆盖当前回合；中断只能停自己的，不能误伤别人。
let activeStop: { controller: AbortController; userId: string } | null = null;
let opChain: Promise<void> = Promise.resolve(); // ACP 操作串行链：同一时刻只有一个操作在碰进程
let switching = false; // 正在切换大脑
let pendingReload = false; // 配置变更要求重启，但当前有回合在跑 → 排到最后一个回合结束（并落盘 runtime.json）
const SWITCH_WAIT_MS = Number(process.env.WEMIND_SWITCH_TIMEOUT_MS) || 120_000; // 回合等切换的上限，与切换自身的启动新大脑的上限一致

export function isTurnInFlight(): boolean {
  return turnDepth > 0;
}

/** 中断结果：停掉了 / 现在没回合在跑 / 跑的是别人的回合（不停）。 */
export type StopOutcome = "stopped" | "idle" | "other";

/**
 * 用户主动中断正在跑的这一轮：发 `session/cancel`（见 `promptAcp` 的 `signal`），
 * 回合按 `TurnStoppedError` 抛出——不重建进程、不重试，队列接着跑下一条。
 * 与「取消整个会话」无关：会话、上下文都保留。
 */
export function stopActiveTurn(userId: string): StopOutcome {
  if (switching || !activeStop) return "idle";
  if (activeStop.userId !== userId) return "other";
  log.warn(`用户中断：停止 ${userId} 的当前回合`);
  activeStop.controller.abort();
  return "stopped";
}

/** 某用户**当前**大脑会话最近一次自报的用量（会话级：`session/new` 之后推的帧也算）；没有 → undefined。 */
export function brainUsageOf(userId: string): AcpUsage | undefined {
  const sid = userSessions.get(userId);
  return sid ? sessionUsage.get(sid) : undefined;
}

/**
 * 所有会碰 ACP 进程的操作（提问 / 新建 / 恢复）都从这里排队：同一时刻只有一个在跑。
 * 微信回合与控制桥是两条独立入口，没有这道门时 `session/new` 会插进 `session/prompt` 中间，
 * 或在恢复会话时把正在跑的回合的 `userSessions` 改掉。
 * `turnDepth` 在**入队时**就加：切脑的 `drainTurn` 要连排队中的操作一起等，不能只看正在跑的那个。
 */
function withBrainOp<T>(fn: () => Promise<T>): Promise<T> {
  turnDepth += 1;
  const run = opChain.then(fn, fn).finally(() => {
    turnDepth -= 1;
    if (turnDepth === 0 && pendingReload) {
      log.info("回合已结束：应用排队的 MCP/config 变更（重启大脑）");
      reset(); // reset 会清掉内存标志与落盘标记
    }
  });
  opChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/** 控制桥请求的等待上限：CLI 已经放弃后，排队中的操作不再执行（见 control-bridge.ts 的 expiresAt）。 */
function expired(deadline?: number): boolean {
  return deadline !== undefined && Date.now() > deadline;
}
const EXPIRED_MSG = "请求已超时（CLI 已不再等待），本次未执行";

/** 切换流程开始时调用：此后新回合在门口等，直到 `endSwitch()`。 */
export function beginSwitch(): void {
  switching = true;
}

export function endSwitch(): void {
  switching = false;
}

/** 切换流程用：等在跑的回合结束（诚实失败——超时说明情况让用户重试，绝不半路砍掉回合）。 */
export async function drainTurn(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isTurnInFlight()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

/** 回合入口用：切换进行中就先等它完成（有界），再继续——避免与启动新大脑抢同一个 ACP 进程。 */
async function waitWhileSwitching(): Promise<boolean> {
  if (!switching) return true;
  log.info("turn waits for in-flight brain switch…");
  return drainSwitch(SWITCH_WAIT_MS);
}

/** 切换期间到达的消息在门口等；等到上限仍未完成就如实报错，不能带着旧进程继续跑。 */
async function waitForBrainSwitch(): Promise<void> {
  if (await waitWhileSwitching()) return;
  throw new Error(
    `大脑切换还没完成（等了 ${Math.round(SWITCH_WAIT_MS / 1000)} 秒），这条消息没有处理，请稍后再发。`,
  );
}

async function drainSwitch(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (switching) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

function isAlive(): boolean {
  return !!brainProcess?.alive;
}

/** 杀进程（按 PID 进程树）并清空内部态；不清磁盘 session 映射（留给重建后 load）。 */
function reset(reason = "acp process reset"): void {
  // 进程被重建就等于配置已生效：无论起因是切脑、排队重载还是回合失败自愈，都不能留着旧标记。
  pendingReload = false;
  clearReloadPending();
  const proc = brainProcess;
  brainProcess = null;
  initialized = false;
  steeringCapable = false;
  configFp = "";
  proc?.kill();
  writePidRecords(BRAIN_PID_FILE, []); // 没有进程 = 没有记录
  failPending(pending, reason);
  userSessions.clear();
  sessionUsage.clear();
  sessionPerf.clear();
  // 进程没了，中断信号也就没意义了：不清理会让下一回合的「停止」误 abort 一个旧控制器。
  activeStop = null;
  clearAcpTurn(turn, host);
}

// ---- 磁盘 session 映射（`<agent>:<userId>` -> sessionId），跨进程重建保上下文 ----
const keyOf = (ag: ResolvedAgent, userId: string): string => sessionKey(ag.name, userId);

function loadSessionMap(ag: ResolvedAgent): Record<string, string> {
  const file = brainSessionMapPath(DATA_DIR);
  let raw: Record<string, string>;
  try {
    raw = readSessionMapStrict(file);
  } catch (e) {
    const backup = backupCorruptSessionMap(file);
    log.warn(
      `session map unreadable (${String(e)}) → ${backup ? `backed up to ${backup}` : "backup failed"}；按空表继续`,
    );
    return {};
  }
  const { map, migrated } = normalizeSessionMap(raw, ag.name);
  if (migrated) saveSessionMap(map); // 立即写入磁盘，避免下次换 agent 时旧条目再被“继承”一次
  return map;
}
function saveSessionMap(m: Record<string, string>): void {
  writeSessionMap(brainSessionMapPath(DATA_DIR), m); // 原子写：半截 JSON 等于所有会话丢失
}

async function ensureProcess(ag: ResolvedAgent): Promise<void> {
  // 先按当前配置算指纹：终端侧改了配置就让本轮重建进程（不在一轮对话中途换配置）。
  const before = configFingerprint(ag, agentRuntime("brain", ag));
  if (isAlive() && initialized && configFp === before) return;
  if (isAlive() && initialized) {
    log.info(`config changed (${ag.name}) → rebuild before next turn`);
  }
  reset();
  const kept: string[] = [];
  const rt = ensureBrainHome(ag); // direct 不写文件；managed 才准备副本
  warnForbiddenNativeMcp(ag, rt); // 只告警：agent 自己配置里有微信 MCP 时提示回环风险
  const env = agentEnv(ag, rt.home, kept, DATA_DIR, {
    direct: rt.mode === "direct",
  }); // 父进程 env → 副本目录 → 预设 env → 预设 envDefaults（父进程已设的不覆盖）
  if (kept.length) log.info(`env defaults kept from parent: ${kept.join(",")}`); // 部署方显式设置的审批类开关
  prepareAgent(ag); // 启动前落盘 agent 需要的派生配置（DSH 的 session-root patch）
  const fp = configFingerprint(ag, rt);
  const stderrTail = new StderrTailer(); // 异常退出时才有输出：见下方 onExit
  const proc = new AcpProcess({
    agent: ag,
    cwd: rt.cwd,
    env,
    onFrame: (frame) => handleAcpFrame(frame, host),
    onStderr: stderrTail.push,
    onStdinError: (error) => {
      const message = `stdin 写入失败：${error.message}`;
      log.error(`${message} -> rebuild`);
      if (brainProcess === proc) reset(message); // 同时 reject 所有 pending，避免请求等到超时
    },
    // 只在"退出的就是当前进程"时才重置，避免旧进程迟到的 exit 误杀新进程
    onExit: ({ code, signal }) => {
      // A：握手前就退出时，把「args 可能漏了 ACP 模式参数」直接写进日志（比只报一行 exited 好查）
      const hint = brainProcess === proc && !initialized ? acpArgsHint(ag) : "";
      (code === 0 ? log.info : log.warn)(`acp exited code=${code} signal=${signal ?? "-"}${hint}`);
      // 非 0 退出才算异常：真正的原因在 stderr 尾部（异常栈原文）。不等：reset() 必须立刻跑。
      if (code !== 0) {
        void stderrTail.onExit(proc.child).then((tail) => log.warn(`acp stderr 尾部:\n${tail}`));
      }
      if (brainProcess === proc) reset();
    },
    onError: (e) => {
      log.error(`acp error ${String(e)}`);
      if (brainProcess === proc) reset();
    },
  });
  proc.spawn();
  brainProcess = proc;
  log.info(
    `spawn ${ag.name} acp pid=${proc.pid} cwd=${rt.cwd} home=${rt.home} bin=${ag.bin} args=[${ag.args.join(" ")}]`,
  );
  // 身份记录（JSON）：manage.ts 据此算进程特征串与展示 live 状态，不必猜「配置里的 agent 是不是正在跑的那个」
  writePidRecords(BRAIN_PID_FILE, [pidRecordOf(proc.pid!, ag)]);
  try {
    const init = await requestAcp(
      host,
      "initialize",
      { protocolVersion: 1, clientCapabilities: {} },
      REQ_TIMEOUT,
    );
    // 插话能力是 agent 自报的（ACP 扩展 `_session/steering`）：没报就当作不支持，绝不试探性发送。
    steeringCapable = steeringCapableOf(init);
  } catch (e) {
    // A：initialize 超时/失败最常见的原因是 args 覆盖漏了 ACP 子命令——把诊断提示附在同一行日志里
    log.error(`initialize failed: ${String(e)}${acpArgsHint(ag)}`);
    throw e;
  }
  initialized = true;
  configFp = fp;
  log.info(
    `initialized${steeringCapable ? " steering=on" : " steering=off（回合中的新消息走排队）"}`,
  );
}

/** 当前 brain 回合的工作目录：沿用当前会话 cwd（含磁盘上已恢复），缺省回退 runtime cwd。 */
export function brainSessionCwd(userId: string, ag: ResolvedAgent = getAgent("brain")): string {
  const rt = agentRuntime("brain", ag);
  const sid = userSessions.get(userId) ?? loadSessionMap(ag)[keyOf(ag, userId)];
  if (!sid) return rt.cwd;
  return usableSessionCwd(getSessionCwd(ag.name, sid), rt.cwd, sid);
}

async function ensureSession(ag: ResolvedAgent, userId: string): Promise<string> {
  const existing = userSessions.get(userId);
  if (existing) return existing;
  const rt = agentRuntime("brain", ag);
  // direct：Agent 自己加载真实配置，只补 overlay.mcp.extra；
  // managed：mcpDelivery=acp 的 Agent 拿 curated 激活集，其余 Agent 自己读副本配置文件。
  const mcpServers = activeMcpServers(ag, rt);
  const map = loadSessionMap(ag);
  const saved = map[keyOf(ag, userId)];
  if (saved) {
    // agent 指定 resume（DSH）；其余仍先 load，失败再试 resume，最后 new
    const methods: Array<"load" | "resume"> =
      ag.restore === "resume" ? ["resume"] : ["load", "resume"];
    const savedCwd = getSessionCwd(ag.name, saved);
    const cwd = usableSessionCwd(savedCwd, rt.cwd, saved);
    for (const method of methods) {
      let restored: any;
      let establishMs = 0;
      try {
        const tEstablish = Date.now();
        restored = await requestAcp(
          host,
          `session/${method}`,
          { sessionId: saved, cwd, mcpServers },
          REQ_TIMEOUT,
        );
        establishMs = Date.now() - tEstablish;
        await drainAcpReplay(host, ag);
      } catch (e) {
        log.warn(`session/${method} failed (${String(e)})`);
        continue;
      }
      // 恢复已经成功：模型设置失败不能退回 session/new——那会丢掉刚恢复的上下文。
      // applyAcpModel 只吞 agent 明确回的带 code 的 JSON-RPC error；超时/写帧失败是连接级问题，
      // 必须抛给上层 reset 重建进程，否则会留下 initialized=true 的卡死大脑。
      await applyAcpModel(host, ag, saved, REQ_TIMEOUT);
      await applyAcpSessionMode(host, ag, saved, availableAcpModes(restored), REQ_TIMEOUT);
      // 先完成所有可能抛错的持久化，再改内存指针：写盘失败不能留下「当前会话已变」的假象。
      if (!savedCwd) setSessionCwd(ag.name, saved, cwd);
      userSessions.set(userId, saved);
      markUsed(ag.name, userId, saved); // 会话登记表：把它顶到「最近使用」（列表按此排序）
      const perf = {
        mcpCount: mcpServers.length,
        nativeMcpCount: Object.keys(nativeMcpServers(ag)).length,
        sessionNewMs: establishMs,
      };
      sessionPerf.set(saved, perf);
      log.info(
        `session/${method} ok ${saved} mcp=[${mcpServers.map((s: any) => s.name).join(",")}] ${formatMcpPerf(perf)}`,
      );
      for (const warning of mcpPerfWarnings(perf)) log.warn(warning);
      return saved;
    }
  }
  const tNew = Date.now();
  const res = (await requestAcp(host, "session/new", { cwd: rt.cwd, mcpServers }, REQ_TIMEOUT)) as {
    sessionId?: string;
  };
  const sessionNewMs = Date.now() - tNew;
  if (!res?.sessionId) throw new Error("session/new returned no sessionId");
  noteAcpStartupInfo(host, res.sessionId, res);
  await applyAcpModel(host, ag, res.sessionId, REQ_TIMEOUT);
  await applyAcpSessionMode(host, ag, res.sessionId, availableAcpModes(res), REQ_TIMEOUT);
  // brain-sessions.json 是「当前会话」的唯一权威：先落盘，再动内存与派生索引。
  touchSessionMapEntry(map, keyOf(ag, userId), res.sessionId);
  saveSessionMap(map);
  setSessionCwd(ag.name, res.sessionId, rt.cwd);
  userSessions.set(userId, res.sessionId);
  ensureEntry(ag.name, userId, res.sessionId); // 会话登记表：新会话进列表（turns 从 0 起）
  const perf = {
    mcpCount: mcpServers.length,
    nativeMcpCount: Object.keys(nativeMcpServers(ag)).length,
    sessionNewMs,
  };
  sessionPerf.set(res.sessionId, perf);
  log.info(
    `session/new ok ${res.sessionId} mcp=[${mcpServers.map((s: any) => s.name).join(",")}] ${formatMcpPerf(perf)}`,
  );
  for (const warning of mcpPerfWarnings(perf)) log.warn(warning);
  return res.sessionId;
}

/** 向大脑（配置的 ACP agent）提问（常驻 + 原生多轮）。失败即重建进程（下条用 session/load 恢复上下文）。 */
/**
 * 把一条新消息**插进正在跑的回合**（不排队）。
 * 只有 agent 在 initialize 里自报 `_meta.steering.supported` 才发；否则返回 `unsupported`，
 * 调用方照旧入队——这就是「能力探测 + 兜底」。
 * 不进 `withBrainOp`：这条请求本来就要和正在跑的回合并发；切脑期间一律不动（返回 idle）。
 */
export async function steerBrain(userId: string, text: string): Promise<SteerOutcome> {
  if (!steeringCapable) return "unsupported";
  if (switching || !isTurnInFlight()) return "idle";
  const sessionId = userSessions.get(userId);
  if (!sessionId) return "no-session";
  try {
    const outcome = await steerAcpSession(host, sessionId, text, REQ_TIMEOUT);
    log.info(`steering ${outcome} (${text.length} 字)`);
    return outcome;
  } catch (e) {
    // 老版本 agent 会回 methodNotFound：不能影响正常回合，只记一条，让调用方入队。
    log.warn(`steering failed -> 排队: ${String(e)}`);
    return "failed";
  }
}

export async function askBrain(
  userId: string,
  message: string,
  onProgress?: (ev: ProgressEvent) => void,
  images?: Array<{ data: string; mimeType: string }>,
  opts: { deadline?: number } = {},
): Promise<string> {
  return (await askBrainTurn(userId, message, onProgress, images, opts)).text;
}

/**
 * 同 `askBrain`，但把**实际答话的 agent** 一并返回。
 * 交接摘要必须记实际大脑：请求排队期间可能刚好切换完成，只读入口时的槽位会记错来源。
 */
export async function askBrainTurn(
  userId: string,
  message: string,
  onProgress?: (ev: ProgressEvent) => void,
  images?: Array<{ data: string; mimeType: string }>,
  opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<{
  text: string;
  agent: string;
  sessionId: string;
  usage?: AcpUsage | null;
}> {
  await waitForBrainSwitch(); // 切换进行中就先在门口等（有界）：绝不在启动新大脑时双起进程
  return withBrainOp(async () => {
    if (expired(opts.deadline)) throw new Error(EXPIRED_MSG);
    if (opts.signal?.aborted) throw new TurnStoppedError("", "用户中断");
    const ag = getAgent("brain"); // 排队期间可能刚切过脑——轮到本操作时才取槽位
    const r = await runTurn(ag, userId, message, onProgress, images, opts.signal);
    // sessionId/usage 一并带出：聊天记录要用「能 resume 的那个会话」归档，不能靠猜。
    return {
      text: r.text,
      agent: ag.name,
      sessionId: r.sessionId,
      usage: r.usage,
    };
  });
}

async function runTurn(
  ag: ResolvedAgent,
  userId: string,
  message: string,
  onProgress?: (ev: ProgressEvent) => void,
  images?: Array<{ data: string; mimeType: string }>,
  signal?: AbortSignal,
  retried = false,
): Promise<{
  text: string;
  sessionId: string;
  usage: AcpUsage | null | undefined;
}> {
  let sid: string;
  try {
    await ensureProcess(ag);
    sid = await ensureSession(ag, userId);
  } catch (e) {
    // 握手/建会话失败后进程可能已经半死（initialize 超时、stdin 断开），不能留着 initialized=true 卡住。
    resetOnConnectionError(e, "ensure");
    throw e;
  }
  beginAcpTurn(turn, sid, onProgress);
  const t0 = Date.now();
  const prompt: unknown[] = [];
  applyMediaToPrompt(prompt, images, ag.images);
  const brainRt = agentRuntime("brain", ag);
  const availability = controlToolsAvailability("brain", ag, brainRt);
  const controlHint = configDirectControlHint("brain", ag, brainRt, brainAccountKey(DATA_DIR));
  const hintMode = availability.available ? "mcp" : "unavailable";
  const previousHint = hintedSessions.get(sid);
  if (previousHint === undefined) {
    hintedSessions.set(sid, hintMode);
    prompt.push({
      type: "text",
      text:
        brainSystemHint(cliCommand(), mediaReplyHint(availability, ag.name)) +
        (controlHint ? `\n\n${controlHint}` : ""),
    });
  } else if (previousHint !== hintMode) {
    hintedSessions.set(sid, hintMode);
    prompt.push({
      type: "text",
      text: `（系统提示：媒体发送能力已变化。${mediaReplyHint(availability, ag.name)}）`,
    });
  }
  if (retried) {
    prompt.push({
      type: "text",
      text: "（系统提示：上一轮因长时间没有任何响应被中断，你可能已经执行过部分步骤。先检查已完成的部分，不要重复，然后继续完成用户的要求。）",
    });
  }
  try {
    const memCwd = getSessionCwd(ag.name, sid) ?? process.cwd();
    const memKey = projectScopeFromCwd(memCwd) ?? "";
    const card = buildMemoryCard(DATA_DIR, memCwd, { accountKey: path.basename(DATA_DIR) });
    if (card && memoryCardSessions.get(sid) !== memKey) {
      memoryCardSessions.set(sid, memKey);
      prompt.push({ type: "text", text: card });
    }
  } catch {
    /* 记忆注入失败不影响对话 */
  }
  prompt.push({
    type: "text",
    text: message || "（用户发来一张图片，请查看并回应）",
  });
  const stop = new AbortController();
  activeStop = { controller: stop, userId }; // 「停止」指令通过它掐掉本回合（同一时刻只有一个回合在跑）
  const turnSignal = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  try {
    const res = await promptAcp(
      host,
      { sessionId: sid, prompt },
      {
        idleMs: PROMPT_IDLE_MS,
        idleCeilingMs: BRAIN_ALARM_MS,
        firstFrameMs: firstFrameMs(ag),
        toolIdleMs: PROMPT_TOOL_IDLE_MS,
        graceMs: PROMPT_GRACE_MS,
        signal: turnSignal,
      },
    );
    const stopReason = acpStopReason(res);
    const txt = acpTurnText(turn, sid);
    // 空回合（无文本、无工具调用）不是成功：pi-acp 0.0.35 会把 agent 拒绝 prompt 的失败
    // 吞成 stopReason=end_turn，以前当成成功发了「（没有内容）」。抛错走重建/重试或失败提示。
    if (acpTurnEmpty(turn, sid)) {
      throw new Error(`agent 未返回任何内容（stopReason=${stopReason ?? "unknown"}）`);
    }
    // 成功回合才登记：轮次 +1、刷新最近使用、首次写入标题（用户消息前 30 字；纯图片消息没有文字 → 留给下一次）
    // 标题取**剥掉交接前缀**后的正文：不然列表里全是「【交接摘要 · 来自 …】」，用户认不出哪条是哪条。
    touchEntry(ag.name, userId, sid, {
      title: titleOf(stripHandoffPrefix(message)),
      usage: turn.lastUsage ?? sessionUsage.get(sid),
    });
    const turnPerf = {
      mcpCount: sessionPerf.get(sid)?.mcpCount ?? 0,
      firstFrameMs: acpTurnFirstFrameMs(turn),
    };
    log.info(
      `prompt ok ${Date.now() - t0}ms stopReason=${stopReason ?? "?"} chunks=${acpTurnChunks(turn, sid)} updateTypes=[${[...turn.seenUpdateTypes].join(",")}] ${formatMcpPerf(turnPerf)}`,
    );
    for (const warning of mcpPerfWarnings(turnPerf)) log.warn(warning);
    return {
      text: txt,
      sessionId: sid,
      usage: turn.lastUsage ?? sessionUsage.get(sid),
    };
  } catch (e) {
    // 用户主动中断：不重建、不重试（这就是它和超时的区别）。
    // 停止只是「叫停这一轮」：连接和进程都当好的留着，下一句直接接得上。
    if (isUserStop(e)) {
      log.info(
        `prompt 用户中断 ${Date.now() - t0}ms chunks=${acpTurnChunks(turn, sid)} ${e.detail}`,
      );
      throw e;
    }
    const chunks = acpTurnChunks(turn, sid);
    const sinceFrame = rpcState.lastFrameAt ? Date.now() - rpcState.lastFrameAt : -1;
    log.warn(
      `prompt FAIL ${Date.now() - t0}ms chunks=${chunks} lastFrameAgo=${sinceFrame}ms err=${String(e)} -> rebuild`,
    );
    reset(); // 自愈：杀掉可能假死的进程，下条消息重建并 session/load 恢复
    // 超时（不是 agent 明确拒绝）时同一回合重试一次：重建进程 + session/load 恢复上下文，
    // 比「把半成品丢给用户、让他再说一遍」体验好得多。cap 超时也重试——只是别把总时长翻倍，所以只一次。
    if (!retried && isPromptStall(e) && !signal?.aborted) {
      log.warn(`prompt 超时，重建进程并恢复会话后重试一次（${String(e)}）`);
      return runTurn(ag, userId, message, onProgress, images, signal, true);
    }
    throw e;
  } finally {
    if (activeStop?.controller === stop) activeStop = null;
    endAcpTurn(turn, sid);
  }
}

/** 用户主动开新会话：丢弃旧 session（含磁盘映射），重建一个全新 session。 */
export async function newSession(userId: string, opts: { deadline?: number } = {}): Promise<void> {
  await waitForBrainSwitch();
  await withBrainOp(async () => {
    if (expired(opts.deadline)) throw new Error(EXPIRED_MSG);
    const ag = getAgent("brain");
    const map = loadSessionMap(ag);
    delete map[keyOf(ag, userId)]; // 只清当前 agent 的；换大脑前那个 agent 的上下文仍保留
    saveSessionMap(map);
    userSessions.delete(userId);
    try {
      await ensureProcess(ag);
      await ensureSession(ag, userId);
    } catch (e) {
      resetOnConnectionError(e, "new session ensure");
      throw e;
    }
  });
}

/**
 * 「恢复会话」：把某条**已有的**会话切回当前，**严格恢复**——只认真接上的 load/resume，
 * 接不上就如实报错，**绝不**回退成 session/new（那会让用户以为上下文回来了，其实是一张白纸），
 * 也**不改**当前会话记录（当前会话原样保留，用户还能继续用）。
 * 成功才动磁盘：userSessions + 当前会话表（`<agent>:<userId>` → 这条）。
 */
export async function resumeSession(
  userId: string,
  sessionId: string,
  opts: { deadline?: number } = {},
): Promise<{ ok: true } | { ok: false; problem: string }> {
  await waitForBrainSwitch();
  return withBrainOp(async () => {
    if (expired(opts.deadline)) throw new Error(EXPIRED_MSG);
    const ag = getAgent("brain");
    const short = sessionId.slice(0, 8);
    try {
      await ensureProcess(ag);
    } catch (e) {
      resetOnConnectionError(e, "resume ensure");
      throw e;
    }
    const rt = agentRuntime("brain", ag);
    const mcpServers = activeMcpServers(ag, rt);
    const savedCwd = getSessionCwd(ag.name, sessionId);
    const cwd = usableSessionCwd(savedCwd, rt.cwd, sessionId);
    const methods: Array<"load" | "resume"> =
      ag.restore === "resume" ? ["resume"] : ["load", "resume"];
    let lastErr = "";
    let connectionError: unknown;
    for (const method of methods) {
      try {
        const restored = await requestAcp(
          host,
          `session/${method}`,
          { sessionId, cwd, mcpServers },
          REQ_TIMEOUT,
        );
        await drainAcpReplay(host, ag);
        await applyAcpModel(host, ag, sessionId, REQ_TIMEOUT);
        await applyAcpSessionMode(host, ag, sessionId, availableAcpModes(restored), REQ_TIMEOUT);
        // 严格恢复：全部持久化成功才改当前会话；失败时磁盘与内存都保持原样，不回退新建。
        const map = loadSessionMap(ag);
        touchSessionMapEntry(map, keyOf(ag, userId), sessionId);
        saveSessionMap(map);
        if (!savedCwd) setSessionCwd(ag.name, sessionId, cwd);
        userSessions.set(userId, sessionId);
        log.info(`resume ok ${sessionId}`);
        return { ok: true };
      } catch (e) {
        lastErr = String(e);
        // 任一连接级失败都说明进程不可信（超时可能已卡死，写帧失败可能 stdin 已断）。
        if (!isExplicitAcpError(e)) connectionError = e;
        log.error(`resume session/${method} failed (${lastErr})`);
      }
    }
    if (connectionError) reset(); // 两次都接不上（或一次明确拒绝、一次连接故障）→ 下条重建，别留卡死进程
    return {
      ok: false,
      problem: `接不上会话 ${short}（该 agent 不支持恢复，或这条会话已被它自己清理）。当前会话没变，可以继续用；要开新的就发「新会话」。${lastErr ? `\n（原因：${lastErr.slice(0, 120)}）` : ""}`,
    };
  });
}

/**
 * 切换流程用：为新 agent 备好进程与（触发者）会话——启动成功才算「新大脑真的能用 ACP 说话」。
 * 会话走既有 ensureSession：该 agent 里有本人的旧会话就 load/resume 恢复上下文，没有就新建。
 * `userId` 为空（CLI 触发、还不知道是谁在聊）时只验进程能握手。
 */
export async function warmup(ag: ResolvedAgent, userId: string): Promise<string> {
  // 切脑与回合共用同一条串行链：新大脑的 initialize/session 不会和正在退场的回合交错。
  return withBrainOp(async () => {
    await ensureProcess(ag);
    if (!userId) return "";
    return ensureSession(ag, userId);
  });
}

/** MCP 激活集变更后调用：重启 acp 进程（重建后会 session/load 恢复上下文）。 */
export function restart(): void {
  reset();
}

/** 切脑成功路径用：切脑本身就是一次重建，不能留着旧大脑排队的重载去杀新 warmup 出来的进程。 */
export function clearQueuedReload(): void {
  pendingReload = false;
  clearReloadPending();
}

export type ReloadState = "applied" | "queued" | "failed";

/**
 * MCP 激活集 / config.reload 变更后用：切换进行中先等它结束（有界），再重启——否则会把正在预热的新大脑杀在半路。
 * 三态：`failed` = 切换在等待上限内仍未结束（这次没重启）；`queued` = 有回合在跑，重启排到回合结束；
 * `applied` = 已当场重启。排队同时写 runtime.json 的 `pendingReload`：进程内布尔会随 daemon 退出消失，
 * 新 daemon 启动时能发现并清掉（按当前配置重建进程本来就已生效）。调用方必须按三态回话，不能一律说「已生效」。
 */
export async function restartForMcpChange(
  reason: string = "MCP/config 变更",
): Promise<ReloadState> {
  if (switching && !(await drainSwitch(SWITCH_WAIT_MS))) return "failed";
  if (isTurnInFlight()) {
    pendingReload = true;
    markReloadPending(reason);
    log.info("MCP/config 已变更：等当前回合结束再重启大脑（不打断正在生成的回复）");
    return "queued";
  }
  clearReloadPending();
  restart();
  return "applied";
}

/** 当前大脑是否接受图片输入（配置里的能力；默认 true）。 */
export function supportsImages(): boolean {
  return getAgent("brain").images;
}

/** 当前 agent 的静默期心跳覆盖（默认 undefined → 15s）。按回合取：热切换后心跳随之改变。 */
export function heartbeatMs(): number | undefined {
  return getAgent("brain").heartbeatMs;
}
