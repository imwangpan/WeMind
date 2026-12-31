import path from "node:path";
import fs from "node:fs";

import { createLogger, DATA_DIR } from "@wemind/wechat-ilink-core";
import {
  ensureWorkerHome,
  workerAccountKey,
  workerSessionMcpServers,
} from "../agents/managed/mcp-worker.js";
import {
  configDirectControlHint,
  controlToolsAvailability,
  mediaReplyHint,
} from "../agents/managed/control-availability.js";
import { nativeMcpServers, warnForbiddenNativeMcp } from "../agents/managed/mcp-brain.js";
import { configFingerprint } from "../agents/config/config-fingerprint.js";
import { formatMcpPerf, mcpPerfWarnings } from "../agents/config/mcp-perf.js";
import { agentRuntime, type AgentRuntime } from "../agents/config/runtime.js";
import { getSessionCwd, setSessionCwd, usableSessionCwd } from "../agents/config/session-cwd.js";
import { buildMemoryCard } from "../memory/inject.js";
import { projectScopeFromCwd } from "../memory/scope.js";
import { ensureWorkspace } from "../agents/config/workspace.js";
import {
  backupCorruptSessionMap,
  normalizeSessionMap,
  readSessionMapStrict,
  sessionKey,
  touchSessionMapEntry,
} from "../sessions/session-map.js";
import {
  applyMediaToPrompt,
  type PromptImage,
  WORKER_UNSUPPORTED_IMAGE_NOTE,
} from "../acp/prompt-media.js";
import { acpArgsHint, agentEnv, prepareAgent, type ResolvedAgent } from "../agents/brain-agents.js";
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
  drainAcpReplay,
  endAcpTurn,
  failPending,
  handleAcpFrame,
  isPromptStall,
  isUserStop,
  newTurnState,
  noteAcpStartupInfo,
  promptAcp,
  requestAcp,
  writeRequestFrame,
  type AcpHost,
  type AcpPending,
  type AcpProgressEvent,
  type AcpUsage,
} from "../acp/protocol/acp-connection.js";
import { AcpProcess } from "../acp/protocol/acp-process.js";
import { StderrTailer } from "../acp/protocol/stderr-tail.js";
import { steerAcpSession, steeringCapableOf, type SteerOutcome } from "../acp/protocol/steering.js";
import { cliCommand } from "../cli/cli-invocation.js";
import { updateRuleHint } from "../shared/update-rule.js";
const log = createLogger("wechat-daemon/worker");

/**
 * worker ACP 连接：**一条连接＝一个 ACP agent 进程**；协议细节（帧处理/请求与回合超时/模型与模式设置/回放静默）与 brain 共用 `acp-connection.ts`，本模块只保留任务侧差异：
 * - **每连接一实例**（child/pending/session/进度全在实例里，不再是模块级全局）——多任务并行要有多个进程；
 *   进程池（worker-pool.ts）持有它们、按 agent 复用，任务结束把连接**还给进程池**而不是杀掉；
 * - **每任务一个 session key**（`task-<编号>@<userId>`），持久化到 worker-sessions.json，重建后 session/load 续上下文；
 * - **cwd = 任务工作目录**（本地派发可指定，默认账号 workspace/worker），配置 home 由 direct（Agent 真实 home）或 managed（WORKER_HOME）决定；
 * - **更宽松超时**（漫长任务，env 可调）；去掉 brain 的「可发图」首轮提示（任务执行不是聊天发图场景）。
 * 自愈：session/prompt 超时/失败 → 只杀**这一条**连接的进程；下次 ask 重建并 session/load 恢复（→ 用户回 `#n 继续` 即可续跑）。
 */

/** 实际生效的任务工作目录：显式 cwd > `WEMIND_WORKER_CWD`（一次性覆盖）> 账号的 worker 默认工作区。 */
export function effectiveWorkerCwd(cwd?: string): string {
  const explicit = cwd?.trim() || process.env.WEMIND_WORKER_CWD?.trim();
  if (explicit) {
    const p = path.resolve(explicit);
    try {
      if (!fs.statSync(p).isDirectory()) throw new Error("不是目录");
    } catch (e) {
      throw new Error(`任务工作目录不可用：${p}（${e instanceof Error ? e.message : String(e)}）`);
    }
    return p;
  }
  const ws = ensureWorkspace("worker", DATA_DIR);
  if (ws.problem) throw new Error(`worker 默认工作区不可用：${ws.problem}`);
  return ws.path;
}
const REQ_TIMEOUT = 30_000; // initialize / session/new
/** 恢复会话（`session/load`）单独给上限：要读历史、回放事件，机器忙时能到几十秒。
 *  实测同一会话手工 load 1.2s，历史上成功也要 10–20s；30s 会在并行跑满时误判「接不上」。
 *  超时只说明慢，不代表 agent 不支持恢复——两者的报错文案要分开。 */
const RESTORE_TIMEOUT = Number(process.env.WEMIND_WORKER_LOAD_MS) || 600_000;
const RESTORE_SOFT_TIMEOUT = Math.min(120_000, RESTORE_TIMEOUT);

/** 恢复会话「超时」——区别于 agent 明确不支持（-32601）。超时说明慢，可以换条连接再试。 */
export function isRestoreTimeout(error: unknown): boolean {
  const text = String(error);
  return /session\/(load|resume) timeout after /.test(text) || /恢复超时/.test(text);
}
const PROMPT_IDLE_MS = Number(process.env.WEMIND_WORKER_IDLE_MS) || 180_000; // 无任何帧多久算"卡死"（比 brain 宽松：3min）
/** 单轮报警阈值 90min（**不再杀进程**，只发推送 + 任务列表亮 ⏰）。同一个数也当空闲预算天花板。
 *  后台编码任务（改码 + 跑测试 + 合分支）实测 30 分钟很容易撞线；判卡死交给 idle（3min 无帧），跑得久只提醒。 */
export const PROMPT_ALARM_MS = Number(process.env.WEMIND_WORKER_CAP_MS) || 5_400_000;
// 在途工具没声明 timeout 时的空闲预算（读文件/抓网页这类）。
const PROMPT_TOOL_IDLE_MS = Number(process.env.WEMIND_TOOL_IDLE_MS) || 300_000;
// 超预算先警告，再给一格宽限才判死。
const PROMPT_GRACE_MS = Number(process.env.WEMIND_PROMPT_GRACE_MS) || 60_000;
const FIRST_FRAME_DEFAULT_MS = 30_000;

/** 首帧超时（配置可覆盖；每轮现算，热切换/指定 agent 后随之改变）。 */
function firstFrameMs(a: ResolvedAgent): number {
  return (
    Number(process.env.WEMIND_WORKER_FIRST_FRAME_MS) || a.firstFrameMs || FIRST_FRAME_DEFAULT_MS
  );
}

export type WorkerProgressEvent = AcpProgressEvent;

let connSeq = 0;

// 已发过媒体提示的 session（`agent:sessionId`）→ 当时的工具可达模式；模式变化时补发简短更新。
const hintedSessions = new Map<string, "mcp" | "unavailable">();
// 记忆卡已注入到的 session → cwd key；新会话或任务 cwd 变化时重新注入。
const memoryCardSessions = new Map<string, string>();

// ---- 磁盘 session 映射（`<agent>:<sessionKey>` -> sessionId），与 brain 同样按 agent 分开存 ----
function sessionMapFile(dir: string): string {
  return path.join(dir, "worker-sessions.json");
}
function loadSessionMap(a: ResolvedAgent, dir: string = DATA_DIR): Record<string, string> {
  const file = sessionMapFile(dir);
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
  const { map, migrated } = normalizeSessionMap(raw, a.name);
  if (migrated) saveSessionMap(map, dir); // 立即写入磁盘，避免下次换 agent 时旧条目再被“继承”一次
  return map;
}
function saveSessionMap(m: Record<string, string>, dir: string = DATA_DIR): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = sessionMapFile(dir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2), "utf-8");
  fs.renameSync(tmp, file); // 原子写：多连接并发时会各自读改写这张表，半截文件会让读方整张丢
}

/** 一条连接：一个 ACP agent 进程 + 它自己的握手/会话/进度状态。 */
export class WorkerConn {
  readonly id: string;
  readonly agent: ResolvedAgent;
  /** 池用来标注「这条连接现在跑的是哪个任务」（空闲时为 undefined）。 */
  taskId?: number;

  private proc: AcpProcess | null = null;
  private initialized = false;
  /** agent 在 initialize 里自报支持 `_session/steering`；不支持时新消息照旧排队。 */
  private steeringCapable = false;
  private configFp = "";
  private idCounter = 0;
  private pending = new Map<number, AcpPending>();
  private sessions = new Map<string, string>(); // sessionKey -> sessionId
  /** sessionId -> 本轮的停止信号：「停止任务」abort 它，与大脑回合同一套链路。 */
  private turnStops = new Map<string, AbortController>();
  /** 每个 sessionId 最近一次 agent 自报的用量（`usage_update`）；回合外（warmup/建会话）推的帧也算。 */
  private sessionUsage = new Map<string, AcpUsage>();
  private sessionPerf = new Map<string, { mcpCount: number; sessionNewMs: number }>();
  private turn = newTurnState(); // 当前回合的拼接缓冲与进度状态
  private rpcState = { lastFrameAt: 0, frameSeq: 0 }; // 最近收帧时间 + 累计序号
  private host: AcpHost;
  private cwd?: string; // 本任务的工作目录（spawn 时生效；子进程 cwd 不可中途改）
  private spawnError?: Error; // spawn 失败的真实原因（cwd 不存在/权限），kill() 用它答复而不是笼统的 killed
  private runtime?: AgentRuntime; // 最近一次准备配置的结果；用于判断本次是 direct 还是 managed（MCP 策略不同）
  /** spawn 后立刻回调：池据此把 pid 身份记录写入磁盘（`wemind stop` 靠它精确找到本进程）。 */
  onSpawn?: (conn: WorkerConn) => void;

  constructor(agent: ResolvedAgent) {
    this.agent = agent;
    this.id = `w${++connSeq}`;
    this.host = {
      pending: this.pending,
      turn: this.turn,
      state: this.rpcState,
      hasProcess: () => !!this.proc,
      noProcessMessage: "no worker process",
      nextId: () => ++this.idCounter,
      write: (payload) => this.write(payload),
      log: (message, level) => {
        const line = `${this.id}(${this.agent.name}) ${message}`;
        if (level === "error") log.error(line);
        else if (level === "warn") log.warn(line);
        else log.info(line);
      },
      onUsage: (sessionId, usage) => this.sessionUsage.set(sessionId, usage),
    };
  }

  isAlive(): boolean {
    return !!this.proc?.alive;
  }

  pid(): number | null {
    return this.proc?.pid ?? null;
  }

  /** 设置本任务的工作目录（下次 spawn 生效）。 */
  setCwd(cwd?: string): void {
    this.cwd = cwd?.trim() || undefined;
  }

  effectiveCwd(): string {
    return effectiveWorkerCwd(this.cwd);
  }

  hasSession(key: string): boolean {
    return this.sessions.has(key);
  }

  /**
   * 让这一轮停下：中止 `ask` 里的信号，`promptAcp` 会立刻发 `session/cancel` 并把回合判停（不等回包、不重建进程）。
   * 与大脑回合是同一套（`acp/protocol/acp-connection.ts` 的 `signal` 分支），这里不再另发通知、也不自己掐点。
   * 没建过会话 / 进程不在 / 当前没在跑 → false（没东西可停）。
   */
  cancelTurn(key: string): boolean {
    const sid = this.sessions.get(key);
    const ctl = sid ? this.turnStops.get(sid) : undefined;
    if (!sid || !ctl || !this.proc?.alive) return false;
    ctl.abort();
    return true;
  }

  /** 这个任务当前是否有回合在跑（插话和停止都只对进行中的回合有意义）。 */
  isTurnInFlight(key: string): boolean {
    const sid = this.sessions.get(key);
    return !!sid && this.turnStops.has(sid) && !!this.proc?.alive;
  }

  /**
   * 把一条新消息插进正在跑的回合（对齐大脑的 `_session/steering`）：
   * 只有 agent 自报支持且本轮确实在跑才发；没插进去的由调用方照旧排队，绝不丢消息。
   */
  async steer(text: string, key: string): Promise<SteerOutcome> {
    if (!this.steeringCapable) return "unsupported";
    if (!this.proc?.alive) return "idle";
    const sid = this.sessions.get(key);
    if (!sid) return "no-session";
    if (!this.turnStops.has(sid)) return "idle";
    try {
      const outcome = await steerAcpSession(this.host, sid, text, REQ_TIMEOUT);
      log.info(`${this.id}(${this.agent.name}) steering ${outcome} (${text.length} 字)`);
      return outcome;
    } catch (e) {
      log.warn(`${this.id}(${this.agent.name}) steering failed -> 排队: ${String(e)}`);
      return "failed";
    }
  }

  /** 杀掉本连接的进程（按 PID 进程树）并清空内存态；不清磁盘 session 映射（留给重建后 load）。 */
  kill(reason?: string): void {
    const proc = this.proc;
    this.proc = null;
    this.initialized = false;
    this.steeringCapable = false;
    this.configFp = "";
    proc?.kill();
    const why =
      reason ??
      (this.spawnError ? `进程启动失败：${this.spawnError.message}` : "worker conn killed");
    failPending(this.pending, why);
    this.sessions.clear();
    this.sessionPerf.clear();
    this.sessionUsage.clear();
    clearAcpTurn(this.turn, this.host);
    log.info(`${this.id}(${this.agent.name}) killed`);
  }

  /** 只断开内存里的绑定，保留磁盘上的会话映射和 cwd：任务结束/连接归还时用，之后还能按任务恢复。 */
  detachSession(key: string): void {
    const sid = this.sessions.get(key);
    if (sid) this.sessionUsage.delete(sid);
    this.sessions.delete(key);
  }

  /** 恢复请求的软超时：到点只告警/提示，不中断请求；硬上限仍是 RESTORE_TIMEOUT。 */
  private restoreSoft(onSlow?: () => void): { timeoutMs: number; onSlow: () => void } | undefined {
    if (RESTORE_SOFT_TIMEOUT >= RESTORE_TIMEOUT) return undefined;
    return {
      timeoutMs: RESTORE_SOFT_TIMEOUT,
      onSlow: () => {
        log.warn(
          `${this.id}(${this.agent.name}) 恢复会话仍在加载（已超过 ${Math.round(RESTORE_SOFT_TIMEOUT / 1000)}s，继续等到 ${Math.round(RESTORE_TIMEOUT / 1000)}s）`,
        );
        onSlow?.();
      },
    };
  }

  /**
   * 按历史会话编号接回一条已结束任务的会话：只做 load/resume，**绝不新建空会话**。
   * 成功后才写回磁盘映射（旧任务结束前可能已把映射清掉，所以必须补写），失败直接抛原因。
   */
  async restoreSession(
    key: string,
    sessionId: string,
    dir: string = DATA_DIR,
    onSlow?: () => void,
  ): Promise<string> {
    const existing = this.sessions.get(key);
    if (existing === sessionId) return existing;
    await this.ensureProcess();
    const mcpServers = workerSessionMcpServers(this.agent, this.runtime, dir, this.taskId);
    const mapKey = sessionKey(this.agent.name, key);
    const savedCwd = getSessionCwd(this.agent.name, sessionId, dir);
    const cwd = usableSessionCwd(savedCwd, this.effectiveCwd(), sessionId);
    const methods: Array<"load" | "resume"> =
      this.agent.restore === "resume" ? ["resume"] : ["load", "resume"];
    const failures: string[] = [];
    for (const method of methods) {
      let establishMs = 0;
      try {
        const tEstablish = Date.now();
        const restored = await requestAcp(
          this.host,
          `session/${method}`,
          { sessionId, cwd, mcpServers },
          RESTORE_TIMEOUT,
          undefined,
          this.restoreSoft(onSlow),
        );
        establishMs = Date.now() - tEstablish;
        await drainAcpReplay(this.host, this.agent);
        await applyAcpModel(this.host, this.agent, sessionId, REQ_TIMEOUT);
        await applyAcpSessionMode(
          this.host,
          this.agent,
          sessionId,
          availableAcpModes(restored),
          REQ_TIMEOUT,
        );
        // 先写磁盘映射再改内存：旧任务的历史会话在旧逻辑下可能没有映射了，这里补上。
        const fresh = loadSessionMap(this.agent, dir);
        touchSessionMapEntry(fresh, mapKey, sessionId);
        saveSessionMap(fresh, dir);
        setSessionCwd(this.agent.name, sessionId, cwd, dir);
        this.sessions.set(key, sessionId);
        const perf = {
          mcpCount: mcpServers.length,
          nativeMcpCount: Object.keys(nativeMcpServers(this.agent)).length,
          sessionNewMs: establishMs,
        };
        this.sessionPerf.set(sessionId, perf);
        log.info(
          `${this.id} restoreSession/${method} ok ${sessionId} mcp=[${mcpServers.map((s: any) => s.name).join(",")}] ${formatMcpPerf(perf)}`,
        );
        for (const warning of mcpPerfWarnings(perf)) log.warn(`${this.id} ${warning}`);
        return sessionId;
      } catch (e) {
        failures.push(String(e));
        log.warn(`${this.id} restoreSession/${method} failed (${String(e)})`);
        // 超时说明同一进程上的旧请求可能还挂着；不再试第二个方法，避免把连接再卡 120 秒。
        if (isRestoreTimeout(e)) break;
      }
    }
    const why = failures.some(isRestoreTimeout)
      ? `恢复超时：${Math.round(RESTORE_TIMEOUT / 1000)} 秒内没有响应，会话还在（可调 WEMIND_WORKER_LOAD_MS 后重试）`
      : "该 agent 不支持恢复、或这条会话已被它自己清理";
    throw new Error(`接不上原会话 ${sessionId}（${why}）。`);
  }

  /** 某任务会话最近一次 agent 自报的用量（包括 `session/new` 之后、恢复会话回放时推来的帧）；没有 → undefined。 */
  /** 当前任务会话的 ACP sessionId（聊天记录归位用）；会话还没建/已清则 undefined。 */
  sessionIdOf(key: string): string | undefined {
    return this.sessions.get(key);
  }

  usageOf(key: string): AcpUsage | undefined {
    const sid = this.sessions.get(key);
    return sid ? this.sessionUsage.get(sid) : undefined;
  }

  /** 提前起进程：只做「起进程 + initialize」，不建会话（任务拿到连接时用；失败由调用方处理）。 */
  async warm(): Promise<void> {
    await this.ensureProcess();
  }

  /**
   * 发一轮 prompt（任务派发或回话续跑），等这一轮 ACP 响应结束，返回拼接文本。
   * 失败即杀本连接的进程（下一轮 ask 重建并 session/load 恢复上下文）→ 配合「继续」实现中断恢复。
   * `strictResume`：磁盘上有旧会话、但 load/resume 都失败时**不静默新建**，直接抛错（续跑场景要的是「上下文接上」，
   * 悄悄换一个空会话会让用户以为续上了、其实什么都不知道）。
   * `images`：本轮随指令一起发来的图片（收件人模式重组后的附件）；agent 不支持看图时降级为一段提示文本，不静默丢图。
   */
  async ask(
    instruction: string,
    key: string,
    onProgress?: (ev: WorkerProgressEvent) => void,
    opts: { strictResume?: boolean; images?: PromptImage[]; onRestoreSlow?: () => void } = {},
    retried = false,
  ): Promise<string> {
    let sid: string;
    try {
      await this.ensureProcess();
      sid = await this.ensureSession(key, opts.strictResume === true, opts.onRestoreSlow);
    } catch (e) {
      // 起进程/建会话失败也要把这一条连接清掉：否则下次 ask 会继续用半死的 child。
      this.kill();
      // 恢复会话超时：agent 可能还在慢慢处理那条 load，在同一条连接上接着等只会继续超时；
      // 换一个干净进程再恢复一次（只重试一次，避免把「真接不上」拖成两倍等待）。
      if (!retried && isRestoreTimeout(e)) {
        log.warn(`${this.id}(${this.agent.name}) 恢复会话超时，换新进程重试一次`);
        return await this.ask(instruction, key, onProgress, opts, true);
      }
      throw e;
    }
    beginAcpTurn(this.turn, sid, onProgress);
    const t0 = Date.now();
    const prompt: unknown[] = [];
    const droppedImages = opts.images?.length ?? 0;
    applyMediaToPrompt(prompt, opts.images, this.agent.images, {
      unsupportedNote: WORKER_UNSUPPORTED_IMAGE_NOTE,
    });
    if (droppedImages > 0 && !this.agent.images) {
      // 降级不丢图，但要能事后核对：日志里写清「几张图变成了文字说明」
      log.info(
        `${this.agent.name} 不支持图片输入，${droppedImages} 张图已改成文字说明（task=${key}）`,
      );
    }
    const hintKey = `${this.agent.name}:${sid}`;
    const workerRt = this.runtime ?? agentRuntime("worker", this.agent);
    const availability = controlToolsAvailability("worker", this.agent, workerRt);
    const controlHint = configDirectControlHint(
      "worker",
      this.agent,
      workerRt,
      workerAccountKey(DATA_DIR),
    );
    const hintMode = availability.available ? "mcp" : "unavailable";
    const previousHint = hintedSessions.get(hintKey);
    if (previousHint === undefined) {
      hintedSessions.set(hintKey, hintMode);
      prompt.push({
        type: "text",
        text:
          "（系统提示：你在后台任务里运行，结果会经微信发给用户。" +
          mediaReplyHint(availability, this.agent.name) +
          " 其余正常用文字/Markdown 回复；别刷屏——每张图片/每个文件也占微信连发额度。此提示只出现一次，无需理会本句。）" +
          (controlHint ? `\n\n${controlHint}` : "") +
          "\n\n" +
          updateRuleHint(cliCommand()),
      });
    } else if (previousHint !== hintMode) {
      hintedSessions.set(hintKey, hintMode);
      prompt.push({
        type: "text",
        text: `（系统提示：媒体发送能力已变化。${mediaReplyHint(availability, this.agent.name)}）`,
      });
    }
    if (retried) {
      prompt.push({
        type: "text",
        text: "（系统提示：上一轮因长时间没有任何响应被中断，你可能已经执行过部分步骤。先检查已完成的部分，不要重复，然后继续完成用户的要求。）",
      });
    }
    try {
      const memCwd = getSessionCwd(this.agent.name, sid, DATA_DIR) ?? this.effectiveCwd();
      const memKey = projectScopeFromCwd(memCwd) ?? "";
      const card = buildMemoryCard(DATA_DIR, memCwd, { accountKey: path.basename(DATA_DIR) });
      if (card && memoryCardSessions.get(hintKey) !== memKey) {
        memoryCardSessions.set(hintKey, memKey);
        prompt.push({ type: "text", text: card });
      }
    } catch {
      /* 记忆注入失败不影响任务 */
    }
    prompt.push({ type: "text", text: instruction || "（继续）" });
    const stop = new AbortController();
    this.turnStops.set(sid, stop); // 「停止任务」通过它叫停本轮（同一时刻一个连接跑一个回合）
    try {
      const res = await promptAcp(
        this.host,
        { sessionId: sid, prompt },
        {
          idleMs: PROMPT_IDLE_MS,
          idleCeilingMs: PROMPT_ALARM_MS,
          firstFrameMs: firstFrameMs(this.agent),
          toolIdleMs: PROMPT_TOOL_IDLE_MS,
          graceMs: PROMPT_GRACE_MS,
          signal: stop.signal,
        },
      );
      const stopReason = acpStopReason(res);
      const txt = acpTurnText(this.turn, sid);
      // 空回合（无文本、无工具调用）不是成功：与 brain 同样防止把失败吞成「（没有内容）」/「（本轮无输出）」。
      if (acpTurnEmpty(this.turn, sid)) {
        throw new Error(`agent 未返回任何内容（stopReason=${stopReason ?? "unknown"}）`);
      }
      const turnPerf = {
        mcpCount: this.sessionPerf.get(sid)?.mcpCount ?? 0,
        firstFrameMs: acpTurnFirstFrameMs(this.turn),
      };
      log.info(
        `${this.id}(${this.agent.name}) prompt ok ${Date.now() - t0}ms stopReason=${stopReason ?? "?"} chunks=${acpTurnChunks(this.turn, sid)} updateTypes=[${[...this.turn.seenUpdateTypes].join(",")}] ${formatMcpPerf(turnPerf)}`,
      );
      for (const warning of mcpPerfWarnings(turnPerf)) log.warn(`${this.id} ${warning}`);
      return txt;
    } catch (e) {
      const chunks = acpTurnChunks(this.turn, sid);
      // 用户叫停：不是失败，不杀进程、不重试——这一轮的半截输出由上层（task-manager）按「已停下」发出去。
      if (isUserStop(e)) {
        log.info(
          `${this.id}(${this.agent.name}) prompt 用户中断 ${Date.now() - t0}ms chunks=${chunks} ${e.detail}`,
        );
        throw e;
      }
      const sinceFrame = this.rpcState.lastFrameAt ? Date.now() - this.rpcState.lastFrameAt : -1;
      log.warn(
        `${this.id}(${this.agent.name}) prompt FAIL ${Date.now() - t0}ms chunks=${chunks} lastFrameAgo=${sinceFrame}ms err=${String(e)} -> rebuild`,
      );
      this.kill();
      if (!retried && isPromptStall(e)) {
        log.warn(`${this.id}(${this.agent.name}) prompt 超时，重建进程并恢复会话后重试一次`);
        return await this.ask(instruction, key, onProgress, opts, true);
      }
      throw e;
    } finally {
      if (this.turnStops.get(sid) === stop) this.turnStops.delete(sid);
      endAcpTurn(this.turn, sid);
    }
  }

  private write(payload: Record<string, unknown>): void {
    const proc = this.proc;
    if (!proc) return;
    writeRequestFrame(proc, payload, this.pending, (error) =>
      log.warn(`${this.id}(${this.agent.name}) 写入 ACP 帧失败：${error.message}`),
    );
  }

  private async ensureProcess(): Promise<void> {
    // 指纹盯真实配置：终端改过就让复用的空闲 worker 重建进程。
    const probe = agentRuntime("worker", this.agent, DATA_DIR, {
      cwd: this.effectiveCwd(),
    });
    const before = configFingerprint(this.agent, probe);
    if (this.isAlive() && this.initialized && this.configFp === before) {
      // 早退也要刷新 runtime：config.reload 改了 homeMode / overlay 后，复用的连接不能继续按旧模式发 MCP 集。
      this.runtime = probe;
      return;
    }
    if (this.isAlive() && this.initialized)
      log.info(`${this.id}(${this.agent.name}) config changed → rebuild`);
    this.kill();
    this.spawnError = undefined; // 上一次的 spawn 失败不能污染这一次
    const kept: string[] = [];
    // direct 不写文件；managed 重新复制副本：长驻的空闲 worker 复用时也能看到终端侧的新配置。
    // 用 effectiveCwd() 而不是 this.cwd：后者不含 WEMIND_WORKER_CWD 一次性覆盖，
    // 否则 spawn 的 cwd 与 session/new 的 cwd 可能不一致。
    const taskCwd = this.effectiveCwd();
    const rt = ensureWorkerHome(this.agent, DATA_DIR, { cwd: taskCwd });
    this.runtime = rt;
    warnForbiddenNativeMcp(this.agent, rt); // 只告警：agent 自己配置里有微信 MCP 时提示回环风险
    // 必须在 ensureWorkerHome 之后取：否则把自己的写入误判成「终端改配置」而每次复用都重启
    const fp = configFingerprint(this.agent, rt);
    const env = agentEnv(this.agent, rt.home, kept, DATA_DIR, {
      direct: rt.mode === "direct",
    }); // 父进程 env → 副本目录（direct 跳过）→ 预设 env（direct 跳过）→ 预设 envDefaults
    if (process.argv[1] && /\.[cm]?js$/i.test(process.argv[1])) env.WEMIND_CLI = process.argv[1];
    // MCP 身份（WEMIND_CONTROL_ROLE/ACCOUNT）不能写进 worker 进程 env：子进程继承后
    // 经 stdio proxy 调 hub 会被误判成内部 worker。固定环境变量由 ACP 会话条目注入；
    // direct 配置文件型则靠系统提示让模型显式传 role/account。
    // CLI 任务 API 只需要 WEMIND_TASK_ROLE：单独一个变量，stdio proxy 不读它。
    // 任务编号也不在这里写：连接会在多条任务间复用，环境变量会过期。
    env.WEMIND_TASK_ROLE = "worker";
    if (kept.length) log.info(`${this.id} env defaults kept from parent: ${kept.join(",")}`);
    prepareAgent(this.agent); // 启动前落盘 agent 需要的派生配置（DSH 的 session-root patch）
    const cwd = rt.cwd;
    const stderrTail = new StderrTailer(); // 异常退出时才有输出：见下方 onExit
    const proc = new AcpProcess({
      agent: this.agent,
      cwd, // 任务工作目录（本地派发可指定，否则默认 WORKER_CWD），区别于副本
      env,
      onFrame: (frame) => handleAcpFrame(frame, this.host),
      onStderr: stderrTail.push,
      onStdinError: (error) => {
        const message = `stdin 写入失败：${error.message}`;
        log.error(`${this.id}(${this.agent.name}) ${message} -> rebuild`);
        if (this.proc === proc) this.kill(message); // 同时 reject 所有 pending，避免请求等到超时
      },
      onExit: ({ code, signal }) => {
        // A：握手前就退出时附上 args 诊断（与 brain 侧同一提示，见 brain-agents.ts 的 acpArgsHint）
        const hint = this.proc === proc && !this.initialized ? acpArgsHint(this.agent) : "";
        (code === 0 ? log.info : log.warn)(
          `${this.id}(${this.agent.name}) exited code=${code} signal=${signal ?? "-"}${hint}`,
        );
        // 非 0 退出才算异常：`exited code=1` 本身不含信息，真正的原因在 stderr 尾部（异常栈原文）。
        // 不能 await：onExit 是同步回调，`kill()` 必须立刻跑（reject 所有 pending），尾部稍后补记。
        if (code !== 0) {
          void stderrTail
            .onExit(proc.child)
            .then((tail) => log.warn(`${this.id}(${this.agent.name}) stderr 尾部:\n${tail}`));
        }
        if (this.proc === proc) this.kill();
      },
      onError: (e) => {
        this.spawnError = e;
        log.error(`${this.id}(${this.agent.name}) error ${String(e)}`);
        if (this.proc === proc) this.kill();
      },
    });
    proc.spawn();
    this.proc = proc;
    log.info(
      `${this.id} spawn ${this.agent.name} worker pid=${proc.pid} cwd=${cwd} home=${rt.home} task=${this.taskId ?? "-"}`,
    );
    this.onSpawn?.(this); // 立刻落 pid 身份记录（在握手之前，`wemind stop` 才来得及找到它）
    try {
      const init = await requestAcp(
        this.host,
        "initialize",
        { protocolVersion: 1, clientCapabilities: {} },
        REQ_TIMEOUT,
      );
      this.steeringCapable = steeringCapableOf(init);
    } catch (e) {
      // spawn 失败（cwd 不存在/权限）不是「args 漏了 acp」，别贴那条误导性提示
      const hint = this.spawnError ? "" : acpArgsHint(this.agent);
      log.error(`${this.id}(${this.agent.name}) initialize failed: ${String(e)}${hint}`);
      throw e;
    }
    this.initialized = true;
    this.configFp = fp;
    log.info(
      `${this.id} initialized${this.steeringCapable ? " steering=on" : " steering=off（回合中的新消息走排队）"}`,
    );
  }

  /** 取会话：内存 → 磁盘（load/resume 恢复） → 新建。key 由调用方给（每任务一个）。
   *  `strictResume`：有旧会话但恢复失败 → 抛「接不上」，绝不静默新建空会话。 */
  private async ensureSession(
    key: string,
    strictResume = false,
    onSlow?: () => void,
  ): Promise<string> {
    const existing = this.sessions.get(key);
    if (existing) return existing;
    // direct：Agent 自己加载真实配置，只补 overlay.mcp.extra；
    // managed：mcpDelivery=acp 的 Agent 拿全量集（除 wechat），其余 Agent 自己读副本配置文件。
    const mcpServers = workerSessionMcpServers(this.agent, this.runtime, DATA_DIR, this.taskId);
    const mapKey = sessionKey(this.agent.name, key);
    const map = loadSessionMap(this.agent);
    const saved = map[mapKey];
    if (saved) {
      const methods: Array<"load" | "resume"> =
        this.agent.restore === "resume" ? ["resume"] : ["load", "resume"];
      const savedCwd = getSessionCwd(this.agent.name, saved);
      const cwd = usableSessionCwd(savedCwd, this.effectiveCwd(), saved);
      const failures: string[] = [];
      for (const method of methods) {
        let establishMs = 0;
        try {
          const tEstablish = Date.now();
          const restored = await requestAcp(
            this.host,
            `session/${method}`,
            { sessionId: saved, cwd, mcpServers },
            RESTORE_TIMEOUT,
            undefined,
            this.restoreSoft(onSlow),
          );
          establishMs = Date.now() - tEstablish;
          await drainAcpReplay(this.host, this.agent);
          await applyAcpModel(this.host, this.agent, saved, REQ_TIMEOUT);
          await applyAcpSessionMode(
            this.host,
            this.agent,
            saved,
            availableAcpModes(restored),
            REQ_TIMEOUT,
          );
          if (!savedCwd) setSessionCwd(this.agent.name, saved, cwd);
          this.sessions.set(key, saved);
          const perf = {
            mcpCount: mcpServers.length,
            nativeMcpCount: Object.keys(nativeMcpServers(this.agent)).length,
            sessionNewMs: establishMs,
          };
          this.sessionPerf.set(saved, perf);
          log.info(
            `${this.id} session/${method} ok ${saved} mcp=[${mcpServers.map((s: any) => s.name).join(",")}] ${formatMcpPerf(perf)}`,
          );
          for (const warning of mcpPerfWarnings(perf)) log.warn(`${this.id} ${warning}`);
          return saved;
        } catch (e) {
          failures.push(String(e));
          log.warn(`${this.id} session/${method} failed (${String(e)})`);
          // 超时说明同一进程上的旧请求可能还挂着；不再试第二个方法，避免把连接再卡一轮超时。
          if (isRestoreTimeout(e)) break;
        }
      }
      if (strictResume) {
        // 超时 ≠ 不支持：把真实原因写进文案，否则用户会被引到「pi 不支持恢复」这种错误方向。
        const why = failures.some(isRestoreTimeout)
          ? `恢复超时：${Math.round(RESTORE_TIMEOUT / 1000)} 秒内没有响应，会话还在（可调 WEMIND_WORKER_LOAD_MS 后重试）`
          : "该 agent 不支持恢复、或这条会话已被它自己清理";
        throw new Error(
          `接不上原会话 ${saved}（${why}）。重试还是同一个结果——想重来请结束这条任务后重新派一条（把进展写进新任务里）。`,
        );
      }
    }
    const newCwd = this.effectiveCwd();
    const tNew = Date.now();
    const res = (await requestAcp(
      this.host,
      "session/new",
      { cwd: newCwd, mcpServers },
      REQ_TIMEOUT,
    )) as { sessionId?: string };
    const sessionNewMs = Date.now() - tNew;
    if (!res?.sessionId) throw new Error("session/new returned no sessionId");
    // direct 模式下 pi 不读 quietStartup：启动摘要会随第一条 chunk 发过来，先记下才能丢掉。
    noteAcpStartupInfo(this.host, res.sessionId, res);
    await applyAcpModel(this.host, this.agent, res.sessionId, REQ_TIMEOUT);
    await applyAcpSessionMode(
      this.host,
      this.agent,
      res.sessionId,
      availableAcpModes(res),
      REQ_TIMEOUT,
    );
    // 先落盘再改内存：写盘失败不能留下「当前会话已变」的假象。
    // 重新读改写：多个连接并存时，别用陈旧的记录整张覆盖（会抹掉别的任务刚写的 key）
    const fresh = loadSessionMap(this.agent);
    touchSessionMapEntry(fresh, mapKey, res.sessionId);
    saveSessionMap(fresh);
    setSessionCwd(this.agent.name, res.sessionId, newCwd);
    this.sessions.set(key, res.sessionId);
    const perf = {
      mcpCount: mcpServers.length,
      nativeMcpCount: Object.keys(nativeMcpServers(this.agent)).length,
      sessionNewMs,
    };
    this.sessionPerf.set(res.sessionId, perf);
    log.info(
      `${this.id} session/new ok ${res.sessionId} mcp=[${mcpServers.map((s: any) => s.name).join(",")}] ${formatMcpPerf(perf)}`,
    );
    for (const warning of mcpPerfWarnings(perf)) log.warn(`${this.id} ${warning}`);
    return res.sessionId;
  }
}

/** 建一条连接（不 spawn；第一次 `warm()`/`ask()` 才起进程）。 */
export function createConn(agent: ResolvedAgent, onSpawn?: (c: WorkerConn) => void): WorkerConn {
  const c = new WorkerConn(agent);
  c.onSpawn = onSpawn;
  return c;
}
