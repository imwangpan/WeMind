import { createLogger, DATA_DIR } from "@wemind/wechat-ilink-core";
import { randomUUID } from "node:crypto";

import { getAgent } from "../agents/agent-slot.js";
import { agentConfigFor, loadBrainConfig } from "../agents/brain-config.js";
import { resolvePresetByName, type ResolvedAgent } from "../agents/brain-agents.js";
import type { PromptImage } from "../acp/prompt-media.js";
import type { Usage } from "../shared/usage.js";
import { acquire, drop, release, poolSummary } from "./worker-pool.js";
import { STATUS_ICON, STATUS_LABEL, since } from "./task-table.js";
import { formatUsage } from "../shared/usage.js";
import { effectiveWorkerCwd, PROMPT_ALARM_MS, type WorkerConn } from "./worker-acp.js";
import { getSessionCwd, setSessionCwd, usableSessionCwd } from "../agents/config/session-cwd.js";
import {
  backupCorruptSessionMap,
  readSessionMapStrict,
  sessionKey,
  touchSessionMapEntry,
  workerSessionMapPath,
  writeSessionMap,
} from "../sessions/session-map.js";
import { registerPiAcpSessionMap } from "../sessions/local-session.js";
import { openHistoryForRead } from "../history/query.js";
import {
  findEndedTaskById,
  searchEndedTasks,
  type EndedTaskCandidate,
} from "../history/task-restore-search.js";
import { LONG_REPLY_THRESHOLD } from "../daemon/messaging/md-reply.js";
import {
  emptyTaskStore,
  loadTaskStore,
  markInterrupted,
  removeTask as removeStoredTask,
  saveTaskStore,
  takeNextId,
  type StoredTask,
  type TaskStore,
  type StoredTaskStatus,
  type TaskOrigin,
} from "./task-store.js";
const log = createLogger("wechat-daemon/task");

/**
 * 任务表：**一条任务一条 worker 连接**，多条任务并行；编号按用户单调递增、永不复用（避免「任务2」在对话里指代变化）。
 *
 * 与改造前的差别（单任务单进程 → 任务表）：
 *  - 派发时决定 agent（默认任务大脑，或 `任务 <agent 名>：正文` 指定）；每条任务一个 session key `task-<编号>@<userId>`；
 *  - 任务结束（`结束任务`）把连接**还回进程池**（同 agent 的下个任务直接复用），而不是杀掉；
 *  - 任务表写入磁盘（tasks.json）：daemon 重启后未完成的标「已中断」并在「任务列表」可见，回 `#n 继续` 才拉进程续跑；
 *  - 一轮失败在**模型/账号侧**（余额、密钥、计费、模型不存在，见 `providerIssue()`）也直接转「已中断」：这类错误重试不会好，而停在「等你回复」会一直抢用户的无编号消息；
 *  - 编号跨重启不归零（nextId 存在表里，只增不减）。
 *
 * 依赖注入（push/typing/stateSink）保持不变：task-manager 不直接依赖发送层与 account，保持可测。
 */

export type TaskStatus = StoredTaskStatus;
export type { TaskOrigin };

/**
 * 一次「送进任务回合」的内容：文字 + 随本轮一起到达的图片。
 * 收件人模式把「先后到达的文字与图片/文件」重组为一个多模态回合，就是这个形状。
 */
export type InjectPayload = {
  text: string;
  images?: PromptImage[];
  meta?: TaskMessageMeta;
  /** 合并多轮待处理消息时，每条的入站信息分别保留（历史与引用各记各的） */
  inbounds?: InboundMessage[];
};

export type TaskMessageMeta = {
  messageId?: string;
  requestId?: string;
  fromTaskId?: number;
  fromRole: "brain" | "worker" | "external";
  expectsReply: boolean;
  createdAt: number;
  /** 微信引用与附件元数据：由适配器统一拼 prompt / 写历史，不提前编进正文 */
  quote?: QuoteRef;
  attachments?: InboundAttachment[];
  notes?: string[];
  /** 一批入站消息（收件人批次 / 合并消息）逐条保留，历史引用各记各的 */
  inbounds?: InboundMessage[];
};

export type InjectDelivery = "immediate" | "queued" | "resumed" | "steered";

export type Task = {
  id: number;
  userId: string;
  /** agent 名（写入磁盘这个；恢复时按名字重新解析，可能已经换了二进制或不可用）。 */
  agent: string;
  /** 会话键：`task-<编号>@<userId>`（worker-sessions.json 里 `<agent>:<key>`）。 */
  key: string;
  status: TaskStatus;
  turns: number;
  startedAt: number;
  lastOutput?: string;
  /** 派发时从任务说明截出的一句话摘要（最多 80 字）。 */
  summary?: string;
  cwd?: string;
  /** 本次运行解析出的 agent（interrupted 任务在恢复前没有）。 */
  ag?: ResolvedAgent;
  conn?: WorkerConn;
  /** 本地命令（`wemind task`）等着的答复编号：起进程有结果了才回，见 `setTaskAckSink`。 */
  ackId?: string;
  /** 下一轮是「从中断处续跑」：会话恢复失败要诚实报错，不能静默换空会话。 */
  strictResume?: boolean;
  /** 用户刚发了「停止任务」：这一轮以 `stopReason=cancelled` 收尾时说明是主动停的，不落成「中断」。 */
  stopping?: boolean;
  /**
   * 「停止任务」到达的时刻；`runTask` 拿它与本轮发起时刻比，判断这个停止信号属不属于本轮。
   * 比布尔 `stopping` 准：布尔只能回答「有人按过停止」，回答不了「按的是不是这一轮」。
   */
  stoppedAt?: number;
  /** 本轮 `conn.ask` 发起时刻（每次进回合时更新）。 */
  turnStartedAt?: number;
  pendingInjects?: InjectPayload[];
  injectResolver?: (payload: InjectPayload | null) => void;
  /** 来源：brain 主动派发 / 用户指令 / 外部 MCP；旧数据缺省按 user。 */
  origin?: TaskOrigin;
  /** 最近一次成功回合结束时 agent 自报的上下文用量（任务列表的「用量」列；不是实时值）。 */
  usage?: Usage;
  /** pending 窗口的截止时间；只有 `status === "pending"` 时有意义。 */
  rejectUntil?: number;
  /** pending 窗口结束后真正启动（TaskDelegation 负责设置/触发）。 */
  heldStart?: () => void;
  /** 被 stopTask 取消 pending 时清掉调度器里的定时器（避免它稍后又 begin）。 */
  onHeldCancel?: () => void;
  /** 本轮已发到第几级「跑得久」报警（1 = 满阈值，2 = 满两倍阈值）。内存态，不进 tasks.json。 */
  alarm?: 0 | 1 | 2;
  /** 从聊天记录恢复出来的任务：下一条消息用「历史恢复」版中性提示，不冒充中断或重启。 */
  restored?: boolean;
  /** 当前绑定的 agent 会话 ID；转回电脑继续时生成 resume 命令。 */
  sessionId?: string;
  /** 刚从电脑端交回、还没在微信侧跑过：下一轮用中性「交接」提示。 */
  fromComputer?: boolean;
  /** 转回电脑继续时，等本轮结算并释放进程后再回执的等待者。 */
  computerSettleWaiters?: Array<() => void>;
  /** 转回电脑继续正在等旧 worker 结算；重复请求要一起等，不能提前返回恢复命令。 */
  computerHandoffPending?: boolean;
  /** 旧 worker 已经结算完成（等待超时后最终结算时，下一次请求能直接完成回执）。 */
  computerHandoffSettled?: boolean;
};

/** 同一任务的消息投递串行化：先到的插话/排队决定顺序，后到的不越过它。 */
import {
  type DeliveryPort,
  type DeliveryReceipt,
  type DeliveryTarget,
  type HistoryPort,
  type InboundAttachment,
  type InboundMessage,
  type QuoteRef,
  type ReplyMedia,
  type SendOpts,
  type StagedAttachment,
  type TurnSpec,
} from "../daemon/turn/contracts.js";
import { normalizeInbound } from "../daemon/turn/inbound.js";
import { ActiveTurnRegistry } from "../daemon/turn/active-registry.js";
import { runTurn } from "../daemon/turn/kernel.js";
import type { ProgressPort } from "../daemon/turn/progress.js";
import { TaskTurnAdapter, taskTurnPolicy, type TaskErrorKind } from "./task-adapter.js";

/** 依赖函数类型（对外提供注入口，Phase 2 后由 boot 基于统一 DeliveryService 提供）。 */
export type TaskPushFn = (to: string, text: string) => void;
export type TaskPushFileFn = (to: string, text: string) => Promise<boolean>;
export type TaskDestinationFn = (userId: string, taskId: number) => string;
export type TaskAckFn = (id: string, text: string) => void;
export type TaskTypingFn = (to: string) => void;

export type TaskStateSnapshot = {
  active: boolean;
  status: TaskStatus | "idle";
  to?: string;
  startedAt?: number;
  updatedAt: number;
  turns: number;
  lastOutput?: string;
  tasks: Array<{
    id: number;
    userId: string;
    agent: string;
    status: TaskStatus;
    turns: number;
    startedAt: number;
    lastOutput?: string;
  }>;
};

export type TaskRecipient = {
  temp?: number;
  sticky?: number;
  /** 临时档配置的 TTL（毫秒），用来写「闲置 N 秒会超时」；缺省按 180 秒。 */
  ttlMs?: number;
};

export type TaskRuntimeDeps = {
  dir?: string;
  push?: TaskPushFn;
  pushFile?: TaskPushFileFn | null;
  typing?: TaskTypingFn;
  destination?: TaskDestinationFn;
  recipient?: (userId: string) => TaskRecipient;
  ack?: TaskAckFn;
  stateSink?: (s: TaskStateSnapshot) => void;
  delivery?: DeliveryPort;
  history?: HistoryPort;
  activeTurns?: ActiveTurnRegistry;
  /** 用户级进度服务（与大脑共享同一实例，必传，不再静默降级）。 */
  progress: ProgressPort;
};

export type TaskRuntime = ReturnType<typeof createTaskRuntime>;

type PushFn = TaskPushFn;
type PushFileFn = TaskPushFileFn;
type DestinationFn = TaskDestinationFn;

export function createTaskRuntime(deps: TaskRuntimeDeps) {
  const injectChains = new WeakMap<Task, Promise<void>>();
  let push: PushFn = deps.push ?? (() => {});
  let pushFile: PushFileFn | null = deps.pushFile ?? null;
  let typing: (to: string) => void = deps.typing ?? (() => {});
  const describeDestinationDefault: DestinationFn = () => NO_RECIPIENT_NOTE;
  let describeDestination: DestinationFn = deps.destination ?? describeDestinationDefault;
  function ackIf(id: string | undefined, text: string): void {
    if (!id) return;
    try {
      ack(id, text);
    } catch {
      /* ignore */
    }
  }
  let currentRecipient: (userId: string) => TaskRecipient = deps.recipient ?? (() => ({}));
  let ack: (id: string, text: string) => void = deps.ack ?? (() => {});
  let stateSink: (s: TaskStateSnapshot) => void = deps.stateSink ?? (() => {});
  let delivery: DeliveryPort | undefined = deps.delivery;
  let history: HistoryPort | undefined = deps.history;
  let activeTurns: ActiveTurnRegistry = deps.activeTurns ?? new ActiveTurnRegistry();
  let progress: ProgressPort = deps.progress;
  const noopHistory: HistoryPort = {
    beginTurn: () => ({ event: () => {}, recordMessageRef: () => {}, finalize: () => {} }),
  };
  const legacyDelivery = (): DeliveryPort => {
    const ok = (kind: DeliveryReceipt["kind"], body?: string): DeliveryReceipt => ({
      ok: true,
      kind,
      body,
      sentAt: Date.now(),
    });
    const sendText = async (
      target: DeliveryTarget,
      text: string,
      _opts?: SendOpts,
    ): Promise<DeliveryReceipt> => {
      if (pushFile && Buffer.byteLength(text, "utf8") > TASK_MD_THRESHOLD) {
        const sent = await pushFile(target.to, text).catch(() => false);
        if (sent) return ok("file", text);
      }
      push(target.to, text);
      return ok("text", text);
    };
    const sendImage = async (_t: DeliveryTarget, _image: Buffer): Promise<DeliveryReceipt> =>
      ok("image", undefined);
    const sendFile = async (_t: DeliveryTarget, file: ReplyMedia): Promise<DeliveryReceipt> =>
      ok("file", file.name);
    return {
      sendText,
      sendMarkdown: sendText,
      sendImage,
      sendFile,
      sendItem: async (_t, _item, fallbackText) => ok("item", fallbackText),
      sendReplyMedia: async (
        target: DeliveryTarget,
        rawText: string,
        opts?: SendOpts,
        staged: StagedAttachment[] = [],
      ) => {
        const receipts: DeliveryReceipt[] = [];
        let mediaCount = 0;
        for (const item of staged) {
          const receipt =
            item.kind === "image"
              ? await sendImage(target, item.data)
              : await sendFile(target, {
                  kind: item.kind === "video" ? "video" : "file",
                  name: item.name,
                  data: item.data,
                });
          receipts.push(receipt);
          if (receipt.ok) mediaCount += 1;
        }
        const receipt = await sendText(target, rawText, opts);
        receipts.push(receipt);
        return { sentText: rawText, receipts, mediaCount };
      },
      sendNotice: async (target, text) => {
        push(target.to, text);
        return ok("notice", text);
      },
    };
  };
  const tasks = new Map<number, Task>();
  /** 同一任务并发恢复去重：多个入口（CLI/MCP/微信）同时恢复同一条时共用一次接回。 */
  const restoreInFlight = new Map<string, Promise<string>>();
  let store: TaskStore = emptyTaskStore();
  let storeDir = deps.dir ?? DATA_DIR;
  const TASK_MD_THRESHOLD = LONG_REPLY_THRESHOLD;
  const DEFAULT_TEMP_TTL_MS = 180_000;

  function configure(next: Partial<TaskRuntimeDeps>): void {
    if (next.dir !== undefined) storeDir = next.dir;
    if (next.push) push = next.push;
    if ("pushFile" in next) pushFile = next.pushFile ?? null;
    if (next.typing) typing = next.typing;
    if (next.destination) describeDestination = next.destination;
    if (next.recipient) currentRecipient = next.recipient;
    if (next.ack) ack = next.ack;
    if (next.stateSink) stateSink = next.stateSink;
    if ("delivery" in next) delivery = next.delivery;
    if ("history" in next) history = next.history;
    if (next.activeTurns) activeTurns = next.activeTurns;
    if (next.progress) progress = next.progress;
  }
  function persist(): void {
    store.tasks = [...tasks.values()].map((t) => {
      const s: StoredTask = {
        id: t.id,
        userId: t.userId,
        agent: t.agent,
        key: t.key,
        status: t.status,
        turns: t.turns,
        startedAt: t.startedAt,
      };
      if (t.lastOutput !== undefined) s.lastOutput = t.lastOutput;
      if (t.summary) s.summary = t.summary;
      if (t.cwd) s.cwd = t.cwd;
      if (t.origin) s.origin = t.origin;
      if (t.usage) s.usage = t.usage;
      if (t.restored) s.restored = true;
      if (t.sessionId) s.sessionId = t.sessionId;
      return s;
    });
    saveTaskStore(store, storeDir);
  }

  function emitState(): void {
    const live = [...tasks.values()].filter(
      (t) => t.status === "pending" || t.status === "running" || t.status === "waiting",
    );
    const primary = live.sort((a, b) => b.startedAt - a.startedAt)[0];
    const snap: TaskStateSnapshot = {
      active: !!primary,
      status: primary?.status ?? "idle",
      updatedAt: Date.now(),
      turns: primary?.turns ?? 0,
      tasks: [...tasks.values()]
        .sort((a, b) => a.id - b.id)
        .map((t) => {
          const e: TaskStateSnapshot["tasks"][number] = {
            id: t.id,
            userId: t.userId,
            agent: t.agent,
            status: t.status,
            turns: t.turns,
            startedAt: t.startedAt,
          };
          if (t.lastOutput !== undefined) e.lastOutput = t.lastOutput;
          return e;
        }),
    };
    if (primary) {
      snap.to = primary.userId;
      snap.startedAt = primary.startedAt;
      if (primary.lastOutput !== undefined) snap.lastOutput = primary.lastOutput;
    }
    try {
      stateSink(snap);
    } catch {
      /* best-effort */
    }
  }

  const PROGRESS = (process.env.WEMIND_WORKER_PROGRESS ?? "0") === "1"; // 默认安静：只在轮次结束/中断推送

  /** 启动时读回任务表：未完成的标「已中断」（**不自动恢复**），编号接着排。 */
  function initTasks(dir: string = DATA_DIR): { interrupted: number[] } {
    storeDir = dir;
    store = loadTaskStore(dir);
    const hit = markInterrupted(store);
    tasks.clear();
    let migratedHandoff = 0;
    for (const t of store.tasks) {
      // 旧版本移交的任务没写 startedAt/lastOutput；启动时按同样口径补一次，避免列表一直空着。
      if (t.status === "waiting" && !t.startedAt && t.sessionId && !t.lastOutput) {
        t.startedAt = Date.now();
        t.lastOutput = handoffNote(t.summary ?? `电脑端会话 ${t.sessionId.slice(0, 8)}`);
        migratedHandoff += 1;
      }
      tasks.set(t.id, { ...t });
    }
    saveTaskStore(store, dir);
    if (hit.length)
      log.info(
        `重启：${hit.length} 条未完成的任务已转为「待继续」（编号 ${hit.map((t) => t.id).join("、")}；回「#<编号> 继续」可续跑）`,
      );
    if (migratedHandoff) log.info(`启动：${migratedHandoff} 条旧移交任务已补上最近结果和开始时间`);
    emitState();
    return { interrupted: hit.map((t) => t.id) };
  }

  // ---- 查询 ----
  const isLive = (t: Task): boolean => t.status === "running" || t.status === "waiting";
  const isPending = (t: Task): boolean => t.status === "pending";
  const liveTasks = (userId: string): Task[] =>
    [...tasks.values()].filter((t) => t.userId === userId && isLive(t)).sort((a, b) => a.id - b.id);
  const pendingTasks = (userId: string): Task[] =>
    [...tasks.values()]
      .filter((t) => t.userId === userId && isPending(t))
      .sort((a, b) => a.id - b.id);
  const awaitingTasks = (userId: string): Task[] =>
    liveTasks(userId).filter((t) => t.status === "waiting");
  const interruptedTasks = (userId: string): Task[] =>
    [...tasks.values()]
      .filter((t) => t.userId === userId && t.status === "interrupted")
      .sort((a, b) => a.id - b.id);
  const listTasks = (userId: string): Task[] =>
    [...tasks.values()].filter((t) => t.userId === userId).sort((a, b) => a.id - b.id);

  /** 收件人目标校验：编号存在且属于该用户（任一状态都算）→ 返回那条任务，否则 null。 */
  function findRecipientTask(to: string, id: number): Task | null {
    const t = tasks.get(id);
    return t && t.userId === to ? t : null;
  }

  /** 是否有任务在跑（waiting 不算）。 */
  const hasRunningTask = (to?: string): boolean =>
    to === undefined
      ? [...tasks.values()].some((t) => t.status === "running")
      : [...tasks.values()].some((t) => t.userId === to && t.status === "running");

  /** 该用户正在跑的任务条数（`running`；`waiting`/`pending` 不算，它们不会产出消息）。 */
  const runningTaskCount = (to: string): number =>
    [...tasks.values()].filter((t) => t.userId === to && t.status === "running").length;

  /** 是否存在活跃任务（可选限定某用户）。 */
  function hasActiveTask(to?: string): boolean {
    return to === undefined ? [...tasks.values()].some(isLive) : liveTasks(to).length > 0;
  }
  /** 池状态摘要（`AI`/`wemind list` 展示用）。 */
  const taskPoolSummary = poolSummary;

  /** 任务标签：多条任务时带编号（单任务免编号，延续改造前的顺手）。 */
  function labelOf(task: Task): string {
    return listTasks(task.userId).length > 1 || liveTasks(task.userId).length > 1
      ? `任务${task.id}`
      : "任务";
  }

  /**
   * pi worker 在 RPC 模式会把技能/扩展清单当成回复前缀（`## Skills` / `## Extensions`）。
   * 这不是任务内容，发送前剥掉；只认这种精确前缀，避免误删用户真正要的清单。
   */
  function stripWorkerContextEcho(text: string): string {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith("## Skills")) return text;
    const lines = trimmed.split("\n");
    let ext = -1;
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i]?.trim() === "## Extensions") {
        ext = i;
        break;
      }
    }
    if (ext < 0) return text;
    let i = ext + 1;
    let sawBlank = false;
    while (i < lines.length) {
      const line = lines[i] ?? "";
      if (line.trim() === "") {
        sawBlank = true;
        i += 1;
        continue;
      }
      if (/^\s*(?:[-*]|\d+\.)\s/.test(line)) {
        // 列表属于 Extensions；如果前面已经出现空行，这一条更可能是正文的开头。
        if (sawBlank) break;
        i += 1;
        continue;
      }
      break;
    }
    if (i >= lines.length) return "";
    return lines.slice(i).join("\n").trim();
  }

  /**
   * 任务推送末尾的「怎么回它」提示。
   *
   * 无前缀消息归当前收件人（临时档优先），没设才归大脑。所以这条提示得看当前收件人：
   * 本任务是生效收件人就直说「直接发正文」；只是临时档时还要写清多久不活跃会超时、到期回落到哪；
   * 收件人是别的任务时才教用户加编号，并说明无前缀消息现在归谁。
   * 这行是用户学习寻址语法的主要入口，只拼在发送文本上，不写进 `lastOutput`。
   */
  function tempIdleText(ttlMs: number | undefined): string {
    const secs = Math.max(1, Math.round((ttlMs ?? DEFAULT_TEMP_TTL_MS) / 1000));
    return `闲置 ${secs} 秒会超时`;
  }

  function taskHints(task: Task, kind: "result" | "interrupted" = "result"): string {
    const id = `#${task.id}`;
    const route = currentRecipient(task.userId);
    const tempHere = route.temp === task.id;
    const stickyHere = route.sticky === task.id;
    // 生效的临时档优先于常驻档，与 `mediaRoute.recipient()` 一致：临时档指向别的任务时，
    // 即使常驻档是这条，无前缀消息也不归它，不能提示「直接发正文」。
    const effectiveHere = tempHere || (!route.temp && stickyHere);
    if (!effectiveHere)
      return kind === "interrupted"
        ? `续跑发「${id} 继续」，补充发「${id} 正文」，想连续发消息先发「${id}」设为收件人，结束发「结束任务 ${task.id}」。`
        : `回这条任务发「${id} 正文」，想连续发消息先发「${id}」设为收件人，结束发「结束任务 ${task.id}」。`;
    // 只有临时档在生效、且常驻档不是同一条任务时，行为才和「永久收件人」不同：要交代多久超时、
    // 到期回落到哪。常驻档就是这条（或常驻档单独生效）时行为不变，不再写档位和超时。
    let expiry = "";
    if (tempHere && !stickyHere) {
      expiry =
        `（${id} 现在是收件人，${tempIdleText(route.ttlMs)}` +
        (route.sticky !== undefined ? `，到期后回落到 #${route.sticky}（默认收件人）` : "") +
        "）";
    }
    return kind === "interrupted"
      ? `续跑发「${id} 继续」，补充直接发正文就行${expiry}，结束发「结束任务 ${task.id}」。`
      : `回这条任务直接发正文就行${expiry}，结束发「结束任务 ${task.id}」。`;
  }

  const NO_RECIPIENT_NOTE = "不带前缀的消息发给大脑。";

  /** 任务列表里 ⏰ 的图例：说的必须是「跑得久」，不是「没动静」——后者是卡住，3 分钟就处理了。 */
  const ALARM_MIN = Math.max(1, Math.round(PROMPT_ALARM_MS / 60_000));
  const LEGEND_ALARM = `⏰ = 这一轮已经跑了 ${ALARM_MIN} 分钟，最终结果还没出来（一直在跑，不是卡住）；⏰⏰ = 已跑满 ${ALARM_MIN * 2} 分钟。要停发「结束任务 <编号>」。`;

  function replyFooter(task: Task, kind: "result" | "interrupted"): string {
    return `\n↩ ${taskHints(task, kind)}${describeDestination(task.userId, task.id)}`;
  }

  /** 推送任务文本（结果 / 中断说明）。超过阈值改发 .md 文件，发了文件就不跟「怎么回它」那行提示。 */
  /**
   * 起一轮任务执行（fire-and-forget，不阻塞调用方）。
   *
   * 调用方全是同步入口（派发、续跑、redrive），不能 `await`；但 `runTask` 内部有 await 之前的同步段
   * （开连接、取 agent 配置等），那里抛出的错不会进 `runTask` 自身的 try/catch，会变成 unhandledRejection。
   * 统一在这里接住：记一条 error，附带任务编号，便于事后查「这条任务怎么没动静了」。
   */
  function startTask(
    task: Task,
    prompt: string,
    images?: PromptImage[],
    meta?: TaskMessageMeta,
  ): void {
    runTask(task, prompt, images, meta).catch((e) =>
      log.error(
        `task ${task.id} runTask 未捕获异常:`,
        e instanceof Error ? (e.stack ?? e.message) : String(e),
      ),
    );
  }

  function pushTaskText(task: Task, text: string, kind: "result" | "interrupted" = "result"): void {
    if (pushFile && Buffer.byteLength(text, "utf8") > TASK_MD_THRESHOLD) {
      void pushFile(task.userId, text)
        .then((ok) => ok || push(task.userId, text + replyFooter(task, kind)))
        .catch(() => push(task.userId, text + replyFooter(task, kind)));
      return;
    }
    push(task.userId, text + replyFooter(task, kind));
  }

  /**
   * `任务结果 <编号>`：完整输出某条任务的最近结果。
   *
   * 为什么需要它：`任务列表` 那格只留 80 字摘要（markdown 表格里塞不下整段），而长结果按阈值早就转成 .md 文件发了，
   * 用户事后想再翻全文就没有入口。任务表为续跑一直存在磁盘上（`tasks.json`），记录本身不裁剪，断的只是「拿全文」这条路。
   * 所以这里**不截断**，长文本由调用方按同一阈值转文件。
   */
  function renderTaskResult(userId: string, id: number): string {
    const task = tasks.get(id);
    if (!task || task.userId !== userId) {
      const known = listTasks(userId)
        .map((t) => `#${t.id}`)
        .join("、");
      return known
        ? `没有 #${id} 号任务。现有：${known}（发「任务列表」看全貌）。`
        : `没有 #${id} 号任务，当前也没有任何任务。`;
    }
    const head = `📄 任务 #${task.id} 的最近结果（${STATUS_LABEL[task.status]} · ${task.turns} 轮）`;
    if (!task.lastOutput?.trim()) return `${head}\n\n（这条任务还没有任何一轮结果。）`;
    return `${head}\n\n${task.lastOutput}`;
  }

  /** `任务列表`：markdown 表格——编号 / 状态 / 最近结果 / agent / 轮次 / 已运行。 */
  function renderTaskList(userId: string): string {
    const all = listTasks(userId);
    if (!all.length)
      return "📋 当前没有任务。派发：直接发「任务：正文」或「任务 <agent 名>：正文」。";
    const intr = all.filter((t) => t.status === "interrupted");
    // 单元格内容会进 markdown 表格：`|` 换成「∣」防破表，换行压成空格，反引号换成单引号（agent 回话里常有行内代码）。
    const cell = (x: string | number): string =>
      String(x).replace(/\|/g, "∣").replace(/\r?\n/g, " ").replace(/`/g, "'");
    const rows = all.map((t) => {
      const age = t.startedAt ? since(Date.now() - t.startedAt) : "?";
      const recent = t.lastOutput
        ? cell(t.lastOutput.replace(/\s+/g, " ").trim()).slice(0, 80)
        : "—"; // ⏰ 直接进状态列（不换行：markdown 表格里的换行会被 cell() 压成空格、微信端也不认 <br>），表下配一行图例。
      const bell = t.status === "running" && t.alarm ? (t.alarm === 2 ? " ⏰⏰" : " ⏰") : "";
      return `| #${t.id} | ${STATUS_ICON[t.status]} ${STATUS_LABEL[t.status]}${bell} | ${recent} | ${formatUsage(t.usage)} | ${cell(t.agent)} | ${t.turns} | ${age} |`;
    });
    const title = intr.length
      ? `📋 任务（${all.length} 条 · ${intr.length} 个待继续）`
      : `📋 任务（${all.length} 条）`;
    // 列序按「用户最想先看到什么」排：编号 → 状态 → 最近结果 → 用量，后面才是 agent / 轮次 / 时长（手机端可左右滑动）。
    // 「用量」是 agent 自报的上下文占用（上一轮结束时），不是实时值；没报就显示「—」。
    // 图标不再单独占一列（2026-11-18 实测后调整），挪进状态列里保留。
    const table = [
      "| 任务 | 状态 | 最近结果 | 用量 | Agent | 轮次 | 时长 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...rows,
    ].join("\n");
    const out = [title, table];
    const live = all.filter(isLive);
    if (live.length > 1)
      out.push(
        "多条正在运行：补一句话用「#<编号> 正文」，想连续发消息先发「#<编号>」设为收件人，结束用「结束任务 <编号>」。",
      );
    if (all.some((t) => t.alarm)) out.push(LEGEND_ALARM);
    if (intr.length)
      out.push(
        `「待继续」= 进程不在了，发「#${intr[0].id} 继续」接着运行；想全部继续就发「全部继续」，想连续发消息先发「#<编号>」设为收件人，不要的用「结束任务 <编号>」清掉。`,
      );
    const onComputer = all.filter((t) => t.status === "on_computer");
    if (onComputer.length)
      out.push(
        `「待电脑继续」= 已交给电脑上的 Agent 接着做，微信不会自动恢复；发「电脑继续 ${onComputer[0]!.id}」看如何在电脑上接着做。`,
      );
    return out.join("\n\n");
  }

  /** 跑得久的报警：只说「慢」，不说「卡住」——卡住是 idle（连续 3 分钟无帧），那条路自己会报「中断了（超时/卡住）」。 */
  function alarmText(task: Task, level: 1 | 2, alarmMs: number): string {
    const mins = Math.round((alarmMs * level) / 60_000);
    const span =
      mins >= 60 ? `${(mins / 60).toFixed(mins % 60 === 0 ? 0 : 1)} 小时` : `${mins} 分钟`;
    return (
      `⏰ #${task.id} 这一轮已经跑了 ${span}，最终结果还没出来` +
      `（一直在跑，不是卡住）；任务列表里该任务会带 ⏰，要停发「停止 ${task.id}」。`
    );
  }

  // ---- 派发与续跑 ----
  /**
   * 派发答复：一律带编号。
   *
   * 早期只有一条任务时不带编号，理由是不啰嗦；但编号现在不复位，且后续回执都写 `#N`，没有编号反而对不上。
   * 派发不会自动设收件人，所以这里明确告诉用户「可以继续和大脑聊」，并给出追加/设收件人/结束的写法。
   */
  function ackFor(task: Task): string {
    return `✅ 已派发任务 #${task.id}（${task.agent} 执行）。你可以继续和大脑对话，需要你决策或中断时我会主动找你；看进展发「任务列表」。\n${taskHints(task)}`;
  }

  /** 解析「本任务用哪个 agent」：显式 agent 名优先，否则默认任务大脑。 */
  function resolveTaskAgent(
    agentKey?: string,
  ): { ok: true; ag: ResolvedAgent } | { ok: false; problem: string } {
    if (!agentKey) return { ok: true, ag: getAgent("worker") };
    const cfg = loadBrainConfig(storeDir);
    const r = resolvePresetByName(agentKey, agentConfigFor(cfg, "worker") ?? cfg);
    return r.ok ? { ok: true, ag: r.agent } : { ok: false, problem: r.problem };
  }

  function shellArg(value: string): string {
    // 提示会被 worker 原样粘进 shell：POSIX 用单引号（路径里有 $、空格、括号都安全），Windows 用双引号。
    if (process.platform === "win32") return `"${value.replace(/"/g, '""')}"`;
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  /** 给 worker 的短命令提示：告诉它自己的编号、怎么查、怎么联系别的任务。 */
  function collabHint(taskId: number, key?: string): string {
    const entry = process.env.WEMIND_CLI?.trim() || process.argv[1];
    const base =
      entry && /\.[cm]?js$/i.test(entry)
        ? `${shellArg(process.execPath)} ${shellArg(entry)}`
        : "wemind";
    const account = key ? ` ${shellArg(key)}` : "";
    return [
      `你的任务编号是 #${taskId}。`,
      "你不能派发新任务；需要别人配合时，给已有任务发消息。",
      "需要查看或联系其它任务时，运行：",
      `${base} task-list${account} --json`,
      `${base} task-show <编号>${account} --json`,
      `${base} task-reply <编号> "内容"${account} --from ${taskId} --json`,
      "已连控制 MCP 时：wemind_task_list / wemind_task_status / wemind_task_inject（from_task_id 填自己编号）；随时调 wemind_help 重看说明。",
      `忘了编号或命令：${base} task-whoami${account} --json；命令用法看 ${base} help。`,
    ].join("\n");
  }

  /** 把任务说明和可选背景拼成 worker 的首轮 prompt；背景截断，避免把整段聊天塞给 worker。 */
  function composeTaskPrompt(
    instruction: string,
    context?: string,
    taskId?: number,
    key?: string,
  ): string {
    const body = (instruction ?? "").trim();
    const bg = (context ?? "").trim();
    const collab = taskId ? `\n\n[协作命令]\n${collabHint(taskId, key)}` : "";
    if (!bg) return body + collab;
    const clipped = bg.length > 4000 ? `${bg.slice(0, 4000)}…` : bg;
    return `[任务]\n${body}${collab}\n\n[背景]\n${clipped}`;
  }

  /** 一句话摘要：确认文案和拒绝后的 brain 提示都用它，避免把整段任务再复述一遍。 */
  function taskSummary(instruction: string, max = 40): string {
    const one = (instruction ?? "").replace(/\s+/g, " ").trim();
    return one.length > max ? `${one.slice(0, max)}…` : one;
  }

  /** 目标不存在时的统一提示：列出已有任务（最多 5 条），让调用方不用再猜编号。 */
  function taskNotFoundMessage(userId: string, id: number): string {
    const all = listTasks(userId);
    if (!all.length) return `没有 #${id} 号任务。当前没有任务。`;
    const shown = all.slice(0, 5).map((t) => {
      const summary = t.summary?.replace(/…$/, "").trim();
      return t.summary && summary ? `#${t.id}（${taskSummary(summary, 32)}）` : `#${t.id}`;
    });
    const more = all.length > 5 ? `等 ${all.length} 条，用 task-list 看全部` : "";
    return `没有 #${id} 号任务。现有：${shown.join("、")}${more}。`;
  }

  function pendingAck(task: Task): string {
    return `⏳ 已安排后台任务 #${task.id}（${task.agent}）；10 秒内回「拒绝」可取消，之后自动开始。\n${taskHints(task)}`;
  }

  /** pending 窗口结束：把任务真正送进 worker 循环（TaskDelegation 的定时器调用）。 */
  function beginTask(id: number): boolean {
    const task = tasks.get(id);
    if (!task || task.status !== "pending" || !task.heldStart) return false;
    const start = task.heldStart;
    task.heldStart = undefined;
    task.rejectUntil = undefined;
    task.startedAt = 0;
    task.status = "running";
    persist();
    emitState();
    start();
    return true;
  }

  /** 取消尚未开始的 pending 任务；已开始/不存在返回 false。 */
  function cancelPendingTask(id: number): boolean {
    const task = tasks.get(id);
    if (!task || task.status !== "pending") return false;
    task.onHeldCancel?.();
    task.heldStart = undefined;
    task.rejectUntil = undefined;
    tasks.delete(id);
    removeStoredTask(store, id);
    persist();
    emitState();
    return true;
  }

  /** 给 brain 的短摘要：只读，按 pending → waiting → running → interrupted 排，最多 3 条/总 500 字。 */
  function taskDigest(userId: string, now = Date.now(), maxChars = 500): string {
    const rank: Record<TaskStatus, number> = {
      pending: 0,
      waiting: 1,
      running: 2,
      interrupted: 3,
      on_computer: 4,
    };
    const picked = listTasks(userId)
      .sort((a, b) => rank[a.status] - rank[b.status] || a.id - b.id)
      .slice(0, 3);
    if (!picked.length) return "";
    const lines: string[] = [];
    for (const t of picked) {
      let extra = "";
      if (t.status === "pending") {
        const left = Math.max(0, Math.ceil(((t.rejectUntil ?? now) - now) / 1000));
        extra = `${left}s 内可拒绝`;
      } else if (t.status === "waiting") extra = "等你回复";
      else if (t.status === "running")
        extra = t.startedAt ? `已跑 ${since(now - t.startedAt)}` : "正在启动";
      else if (t.status === "on_computer") extra = "待电脑继续";
      else extra = "待继续";
      lines.push(`#${t.id} ${extra}（${t.agent}）`);
    }
    const head = "【后台任务摘要】";
    let out = head;
    for (const line of lines) {
      if (out.length + line.length + 1 > maxChars) break;
      out += `\n${line}`;
    }
    return out === head ? "" : out;
  }

  /**
   * 派发新任务（后台异步执行，立即返回答复文案，不阻塞调用方）。
   * `agentKey`：`任务 <agent 名>：正文` 指定的 agent；`cwd`：本地派发指定的任务工作目录。
   * `graceMs`：>0 时先建 `pending` 任务，窗口内可取消；窗口结束由 TaskDelegation 调 `beginTask()`。
   * `context`：可选的背景说明，拼在 worker 首轮 prompt 里（最多 4000 字）。
   */
  function dispatchTask(
    to: string,
    instruction: string,
    opts: {
      cwd?: string;
      agentKey?: string;
      ackId?: string;
      /** 随首轮一起到达的图片（收件人模式重组后的附件）。 */
      images?: PromptImage[];
      /** 首轮消息的引用/附件/消息 ID（由适配器统一写 prompt 与历史）。 */
      meta?: TaskMessageMeta;
      /** 任务建好后回调其编号（收件人模式据此把指针指向这条任务）。 */
      onTaskId?: (id: number) => void;
      /** 来源：brain / user / mcp。 */
      origin?: TaskOrigin;
      /** worker 首轮 prompt 的背景；不传就只发任务说明。 */
      context?: string;
      /** 大于 0 时先进入 pending，给用户一个拒绝窗口。 */
      graceMs?: number;
      /** 结构化结果；控制 MCP 不再靠中文/emoji 前缀判断成功。 */
      onOutcome?: (ok: boolean) => void;
    } = {},
  ): string {
    const text = (instruction ?? "").trim();
    if (!text) {
      opts.onOutcome?.(false);
      const r = "要派发的任务正文是空的。";
      ackIf(opts.ackId, r);
      return r;
    }
    const got = resolveTaskAgent(opts.agentKey);
    if (!got.ok) {
      opts.onOutcome?.(false);
      const r = `❌ 不能用「${opts.agentKey}」执行任务：${got.problem}`;
      ackIf(opts.ackId, r);
      return r;
    }
    const id = takeNextId(store, to);
    const grace = Math.max(0, opts.graceMs ?? 0);
    const task: Task = {
      id,
      userId: to,
      agent: got.ag.name,
      key: taskKeyOf(id, to),
      status: grace > 0 ? "pending" : "running",
      turns: 0,
      startedAt: 0, // 真正起进程时再定（pending 还没开始，别伪造时长）
      ag: got.ag,
      origin: opts.origin ?? "user",
      summary: taskSummary(text, 80),
    };
    if (opts.cwd) task.cwd = opts.cwd;
    if (opts.ackId) task.ackId = opts.ackId;
    const prompt = composeTaskPrompt(text, opts.context, id, to);
    if (grace > 0) {
      task.rejectUntil = Date.now() + grace;
      task.heldStart = () => startTask(task, prompt, opts.images, opts.meta);
    }
    tasks.set(id, task);
    opts.onTaskId?.(id);
    persist();
    emitState();
    if (grace > 0) {
      opts.onOutcome?.(true);
      return pendingAck(task);
    }
    startTask(task, prompt, opts.images, opts.meta);
    opts.onOutcome?.(true);
    return ackFor(task);
  }

  /** 会话键：带用户，避免多用户的编号相撞。 */
  function taskKeyOf(id: number, userId: string): string {
    return `task-${id}@${userId}`;
  }

  function inboundsFromMeta(task: Task, text: string, meta?: TaskMessageMeta): InboundMessage[] {
    if (meta?.inbounds?.length) return meta.inbounds;
    return [inboundFromMeta(task, text, meta)];
  }

  function inboundFromMeta(task: Task, text: string, meta?: TaskMessageMeta): InboundMessage {
    return normalizeInbound(
      {
        text,
        quote: meta?.quote,
        attachments: meta?.attachments,
        notes: meta?.notes,
        messageId: meta?.messageId,
        source: meta?.fromTaskId !== undefined ? "collab" : "wechat",
        fromTaskId: meta?.fromTaskId,
        receivedAt: meta?.createdAt ?? Date.now(),
      },
      task.userId,
    );
  }

  function waitForInject(task: Task): Promise<InjectPayload | null> {
    if (task.pendingInjects?.length) {
      const items = task.pendingInjects; // 多条暂存按序合并喂下一轮，一条不丢
      task.pendingInjects = undefined;
      const images = items.flatMap((i) => i.images ?? []);
      return Promise.resolve({
        text: items
          .map((i) => i.text)
          .filter(Boolean)
          .join("\n"),
        images: images.length ? images : undefined,
        inbounds: items.flatMap((i) => inboundsFromMeta(task, i.text, i.meta)),
      });
    }
    return new Promise((resolve) => {
      task.injectResolver = resolve;
    });
  }

  /** 任务循环：每轮 ask → 推送本轮输出 → 等用户回话 → 续跑。绝不在 mainLoop 里 await 它。 */
  async function runTaskInner(
    task: Task,
    firstInstruction: string,
    firstImages?: PromptImage[],
    firstMeta?: TaskMessageMeta,
  ): Promise<void> {
    const ag = task.ag;
    if (!ag) {
      log.error(`task ${task.id} 没有 agent（内部错误）`);
      settleComputerHandoff(task);
      return;
    }
    if ((task.status as string) === "on_computer") {
      settleComputerHandoff(task);
      return;
    }
    task.status = "running";
    emitState();
    const got = await acquire(ag, task.id, task.cwd);
    if (!got.ok) {
      if ((task.status as string) === "on_computer") {
        settleComputerHandoff(task);
        return;
      }
      const msg = `⚠️ 任务 #${task.id} 没起得来：${got.problem}`;
      // 续跑（`strictResume`）起不来 ≠ 新派发起不来：新任务从没跑过，删掉是对；续跑的记录必须留着——
      // 用户是照着「修好后回「#n 继续」」的提示来的，删掉记录等于把编号和会话键一起丢了，还得重派一条。
      if (task.strictResume === true) {
        task.strictResume = false;
        task.status = "interrupted";
        task.lastOutput = msg;
        persist();
        emitState();
        push(
          task.userId,
          `${msg}（任务记录还在，处理好后按下面方式续跑）` + replyFooter(task, "interrupted"),
        );
        ackIf(task.ackId, msg);
        return;
      }
      tasks.delete(task.id);
      persist();
      emitState();
      push(task.userId, msg);
      ackIf(task.ackId, msg); // 本地命令要的是「到底派上了没有」——这里才是答案
      return;
    }
    if ((task.status as string) === "on_computer") {
      // 起进程期间被转回电脑继续：新进程直接丢掉，不绑定到任务上。
      drop(got.conn);
      settleComputerHandoff(task);
      emitState();
      log.info(`task ${task.id} 转电脑继续：起进程后直接释放`);
      return;
    }
    let conn = got.conn;
    task.conn = conn;
    conn.setCwd(task.cwd);
    if (!task.startedAt) task.startedAt = Date.now();
    persist();
    emitState();
    ackIf(task.ackId, ackFor(task)); // 起进程成功：这时才敢说「已派发」
    task.ackId = undefined;
    log.info(`task ${task.id} start agent=${ag.name} conn=${conn.id} cwd=${conn.effectiveCwd()}`);

    let payload: InjectPayload | null = {
      text: firstInstruction,
      images: firstImages,
      ...(firstMeta ? { meta: firstMeta } : {}),
      ...(firstMeta?.inbounds?.length ? { inbounds: firstMeta.inbounds } : {}),
    };
    while (tasks.get(task.id) === task && payload) {
      // 等用户回话时连接已经 release，续跑前重新取一条；取不到就如实转「已中断」。
      if (!task.conn) {
        const again = await acquire(ag, task.id, task.cwd);
        if (!again.ok) {
          if ((task.status as string) === "on_computer") {
            settleComputerHandoff(task);
            break;
          }
          task.status = "interrupted";
          task.lastOutput = `⚠️ 任务 #${task.id} 续跑没起得来：${again.problem}`;
          persist();
          emitState();
          pushTaskText(task, task.lastOutput, "interrupted");
          break;
        }
        if ((task.status as string) === "on_computer") {
          drop(again.conn);
          settleComputerHandoff(task);
          break;
        }
        conn = again.conn;
        task.conn = conn;
        conn.setCwd(task.cwd);
      }
      conn = task.conn;
      const { text: instruction, images } = payload;
      typing(task.userId); // 立即一次「正在输入」
      // 每 5s 续命（客户端 typing 约 5–8s 过期；不占连发上限，请求量比 3s 少 40%）；
      // 同一根定时器顺带看「这一轮跑了多久」：满阈值先推一条、任务列表亮 ⏰，但**不杀进程**（2026-12-08）。
      const turnStartedAt = Date.now();
      task.alarm = 0;
      const ti = setInterval(() => {
        typing(task.userId);
        if (tasks.get(task.id) !== task) return;
        const ran = Date.now() - turnStartedAt;
        // 每 5s 现读一次阈值（不在模块顶层冻结）：改环境变量后不用重构派发逻辑就能调，也方便单测毫秒级验证。
        const alarmMs = Number(process.env.WEMIND_WORKER_CAP_MS) || PROMPT_ALARM_MS;
        const level: 0 | 1 | 2 = ran >= alarmMs * 2 ? 2 : ran >= alarmMs ? 1 : 0;
        if (level === 0 || level <= (task.alarm ?? 0)) return;
        task.alarm = level;
        emitState();
        push(task.userId, alarmText(task, level, alarmMs));
      }, 5000);
      let wasResume = false;
      let adapter: TaskTurnAdapter | undefined;
      const turnStartMs = Date.now();
      const errorMessage = (kind: TaskErrorKind, why: string): string => {
        if (kind === "resume-fail") {
          return `⚠️ #${task.id} 号任务这次接不上：${why}（这条任务的记录还在；要重来就「结束任务 ${task.id}」后重新派一条。）`;
        }
        const label = labelOf(task);
        if (kind === "provider") {
          const prov = providerIssue(why);
          return `⚠️【${label}】中断了（${prov ?? "账号/模型问题"}）。这类错误重试也不会好——把账号/模型处理好后再续跑。`;
        }
        return `⚠️【${label}】中断了（${reason(new Error(why))}）。`;
      };
      try {
        wasResume = task.strictResume === true;
        task.strictResume = false;
        task.turnStartedAt = turnStartMs;
        const rtDelivery = delivery ?? legacyDelivery();
        const formatError = (kind: TaskErrorKind, e: unknown): string => {
          const why = String(e instanceof Error ? e.message : e);
          if (tasks.get(task.id) === task) {
            task.stopping = false;
            task.stoppedAt = undefined;
            if (kind === "resume-fail") {
              task.status = "interrupted";
              task.lastOutput = errorMessage(kind, why);
              persist();
              emitState();
              log.warn(`task ${task.id} resume failed（接不上，已转「已中断」）:`, why);
            } else {
              log.error(`task ${task.id} turn failed:`, why);
              if (wasResume) task.strictResume = true;
              task.status = "interrupted";
              if (kind === "provider") {
                const prov = providerIssue(why) ?? "账号/模型问题";
                task.lastOutput = errorMessage(kind, why);
                persist();
                emitState();
                log.warn(`task ${task.id} provider issue（${prov}）→ 已转「已中断」`);
              } else {
                task.lastOutput = `⚠️【${labelOf(task)}】中断了（${reason(new Error(why))}）。`;
                persist();
                emitState();
              }
            }
          }
          return errorMessage(kind, why) + replyFooter(task, "interrupted");
        };
        adapter = new TaskTurnAdapter({
          taskId: task.id,
          sessionKey: task.key,
          agent: ag.name,
          conn,
          wasResume,
          images,
          progress: PROGRESS,
          classifyError: (e, resume) => {
            const why = String(e instanceof Error ? e.message : e);
            if (resume && why.includes("接不上")) return "resume-fail";
            if (providerIssue(e)) return "provider";
            return "other";
          },
          formatSuccess: (raw, stoppedByUser, hasOutput) => {
            const label = `任务 #${task.id}`;
            const clean = stripWorkerContextEcho(hasOutput ? raw : "（本轮无输出）");
            const body = stoppedByUser ? `⏸ 已按你的要求停下。\n\n${clean}` : clean;
            if (tasks.get(task.id) === task) {
              task.stopping = false;
              task.stoppedAt = undefined;
              task.turns += 1;
              const sid = conn.sessionIdOf(task.key);
              if (sid) task.sessionId = sid;
              const usage = conn.usageOf(task.key);
              if (usage) task.usage = usage;
              task.lastOutput = `🤖【${label}】\n${body}`;
            }
            return `🤖【${label}】\n${body}${replyFooter(task, "result")}`;
          },
          formatStopped: (raw) => {
            if (task.status === "on_computer") {
              task.stopping = false;
              task.stoppedAt = undefined;
              return "";
            }
            const clean = stripWorkerContextEcho(raw);
            task.stopping = false;
            task.stoppedAt = undefined;
            task.lastOutput = `⏸【${labelOf(task)}】已按你的要求停下。${clean ? `\n\n${clean}` : ""}`;
            persist();
            emitState();
            log.info(`task ${task.id} 用户叫停（不重建进程）`);
            return `${task.lastOutput}${replyFooter(task, "interrupted")}`;
          },
          formatError,
          isStoppedByUser: () => task.stoppedAt !== undefined && task.stoppedAt >= turnStartMs,
        });
        const inbounds = payload.inbounds ?? [inboundFromMeta(task, instruction, payload.meta)];
        const spec: TurnSpec = {
          kind: "task",
          userId: task.userId,
          agent: ag.name,
          inbound: inbounds,
          taskId: task.id,
          sessionRef: task.key,
          origin: task.origin,
          startedAt: turnStartMs,
          cwd: conn.effectiveCwd(),
        };
        const outcome = await runTurn(spec, {
          adapter,
          policy: taskTurnPolicy(formatError, () => adapter!.lastErrorKind),
          delivery: rtDelivery,
          progress,
          history: history ?? noopHistory,
          activeTurns,
          rethrow: false,
        });
        if (outcome.status === "stopped" || outcome.meta?.["stopped"]) {
          break;
        }
        if (outcome.status === "failed") {
          if (tasks.get(task.id) !== task) {
            task.stopping = false;
            task.stoppedAt = undefined;
          }
          break;
        }
        // 状态更新已在 formatSuccess 中先于发送完成；这里只处理任务被替换/移除的情况。
        if (tasks.get(task.id) !== task) break;
      } finally {
        clearInterval(ti); // 本轮结束停 typing
        task.alarm = 0; // 报警只对「这一轮」有效：跑完/中断就归零，下次从 0 计
      }
      if (tasks.get(task.id) !== task) break;
      if ((task.status as string) === "on_computer") break;
      task.status = "waiting";
      persist();
      emitState(); // → waiting（task-list 可见「等你回复」）
      // 「等你回复」不占并发名额：先把连接还回池里，再等用户回话；下一轮再 acquire，会话由 worker-sessions.json 恢复。
      // 顺序很重要：先还再等，3 条任务同时等待时才不会占满池子，把第 4 条任务挡在外面。
      if (task.conn) {
        release(task.conn);
        task.conn = undefined;
      }
      payload = await waitForInject(task); // null = stop
      if (tasks.get(task.id) === task) {
        if ((task.status as string) === "on_computer") break;
        task.status = "running";
        persist();
        emitState();
      }
    }
    // 收尾：连接还给进程池（活着才有复用价值；被 stop 时可能已经死了，release 会就地清掉空壳）。
    // 当前会话记录只在「任务真的结束」（已被 stop、不在表里）时清掉：回到「已中断」的任务要留着它，用户重述进展后还能再试。
    if (task.conn === conn) {
      // 收尾只断开内存绑定，保留磁盘会话映射/cwd：任务结束后仍可按历史恢复，连接也能安全还给池。
      try {
        if (typeof conn.detachSession === "function") conn.detachSession(task.key);
      } finally {
        if ((task.status as string) === "on_computer") drop(conn);
        else release(conn);
        task.conn = undefined;
      }
    }
    emitState();
    log.info(`task ${task.id} loop ended`);
    settleComputerHandoff(task);
  }

  async function runTask(
    task: Task,
    firstInstruction: string,
    firstImages?: PromptImage[],
    firstMeta?: TaskMessageMeta,
  ): Promise<void> {
    try {
      await runTaskInner(task, firstInstruction, firstImages, firstMeta);
    } catch (e) {
      // 未捕获异常也要尽量断开连接并唤醒等待「电脑继续」的请求，不能让微信消息处理永久挂起。
      const conn = task.conn;
      if (conn) {
        try {
          if (typeof conn.detachSession === "function") conn.detachSession(task.key);
        } catch {
          /* best-effort */
        }
        try {
          if ((task.status as string) === "on_computer") drop(conn);
          else release(conn);
        } catch {
          /* best-effort */
        }
        task.conn = undefined;
      }
      throw e;
    } finally {
      settleComputerHandoff(task);
    }
  }

  function reason(e: unknown): string {
    const s = String(e instanceof Error ? e.message : e);
    if (/no-first-frame|idle|timeout/i.test(s)) return "超时/卡住";
    return "执行出错";
  }

  /**
   * 像不像「等一会儿重试就会好」的限流/过载。**先判它**，像就一律不归类为账号问题。
   *
   * 为什么必须先判：Google 的**按分钟**限流原文是「Quota exceeded for quota metric '…requests per minute'…」（HTTP 429），只按关键字会把限流误判成额度问题、把任务提前转「已中断」——而文档口径是「限流不算」。这里宁可漏判一个限流（退回老行为：停在等你回复），也不让限流误触发。
   * 判的是**文本里有没有限流语义**，**故意不看裸的状态码 `429`**：各家把 HTTP 状态塞进错文本的形态不一，而 OpenAI 的余额耗尽（「You exceeded your current quota, please check your plan and billing details」）本身就是 HTTP 429——按状态码判会把真正的账号问题放过。`overloaded` 是 Anthropic 的 529（过载，可重试）。
   * `-32603` 本身**不**在这里判——只有它包着的 provider 文案算（DSH 的余额不足就是这样包出来的），所以本函数只看文本、不看 code。
   */
  const RATE_LIMIT_LIKE =
    /rate limit|rate_limit|ratelimit|too many requests|requests per minute|per minute|resource_exhausted|overloaded/i;

  /**
   * 这一轮失败是不是「模型/账号侧」的问题（额度、余额、密钥、鉴权、计费、模型不存在）——这类错误重试也不会好，得等用户把账号修好。
   *
   * 为什么单独认这一类：**停在「等你回复」的任务会抢用户下一条无编号消息**（「谁在等就喂谁」）。一条余额不足的任务因此会不断吞掉日常消息、每次都白失败一轮（真机踩过：它把「在吗」吃掉了）。认出来就转「已中断」，用户修好账号后回「继续」/`#n 继续` 再续跑。
   *
   * 用关键字判（错误文本来自各 agent 的 provider，措辞不统一），**认不出的一律按老规矩停在「等你回复」**——宁可多抢一次，也不要把偶发失败误判成账号问题。限流（429/rate limit）不算（见上面的 `RATE_LIMIT_LIKE`）：等一会儿重试就会好，仍走老路。
   */
  function providerIssue(e: unknown): string | null {
    const s = String(e instanceof Error ? e.message : e);
    if (RATE_LIMIT_LIKE.test(s)) return null;
    if (
      /insufficient balance|balance is insufficient|insufficient[ _]funds|insufficient_quota|insufficient credits|credit balance|requires more credits|quota exceeded|exceeded your current quota|out of credits|余额不足|额度不足|欠费|请充值/i.test(
        s,
      )
    )
      return "额度/余额不足";
    if (
      /no api key|invalid api key|incorrect api key|api key not valid|invalid x-api-key|authentication required|unauthorized|not authenticated/i.test(
        s,
      )
    )
      return "密钥/鉴权有问题";
    if (/payment required|"code"\s*:\s*402|billing/i.test(s)) return "计费问题";
    // 「模型不存在」各家的写法都不同：OpenAI 的 model_not_found、Anthropic 的 no such model、
    // DeepSeek 的 Model Not Exist、Gemini 的 `models/<名> is not found`、还有「The model '…' does not exist」。
    // 中间那段用 [^\n]{0,80} 兜住带引号/带点的模型名（gpt-3.5-turbo 里有点，不能用 [^.]）。
    if (
      /model_not_found|no such model|unknown model|model[ _]?not[ _]?(?:found|exist)|model\S*\b[^\n]{0,80}\b(?:not found|does not exist)/i.test(
        s,
      )
    )
      return "模型不可用";
    return null;
  }

  /** 续跑时带上「上一轮最后说了什么」：会话恢复带回历史，但最后那轮的结论常不在里面。 */
  function recapForResume(lastOutput: string | undefined, max = 800): string {
    const last = (lastOutput ?? "").trim();
    if (!last) return "";
    const brief = last.length > max ? `${last.slice(0, max)}…` : last;
    return `\n你上一轮的最后输出（用来接上进度；别照抄、也别重复已经做过的动作）：\n${brief}`;
  }

  /**
   * 续跑一条任务：按原 agent 拉进程 + session/load 恢复上下文，然后照常跑循环。
   *
   * `mode`：
   * - `resume`（默认）——这条任务上一轮**被打断**：要提醒它核对上一步的副作用，别重复动手。
   * - `restart`——上一轮**已经完整结束**，只是 daemon 重启把进程带走了：会话接上就行，不吓唬它。
   * - `restored`——从历史恢复的已结束任务：附中性恢复说明，不冒充中断或重启。
   */
  type ResumeResult = { ok: boolean; text: string };

  function resumeTask(
    task: Task,
    instruction: string,
    images?: PromptImage[],
    mode: "resume" | "restart" | "restored" | "handoff" = "resume",
    meta?: TaskMessageMeta,
  ): ResumeResult {
    const got = resolveTaskAgent(task.agent);
    if (!got.ok) {
      // 返回而不是 push：微信侧一样会看到（injectTask 的返回值由调用方当答复发出去），CLI 侧则能拿到真话，
      // 否则「接不上」只进 daemon 日志、CLI 却报「已发送」。
      return {
        ok: false,
        text: `⚠️ 接不上 #${task.id} 号任务（原 agent「${task.agent}」现在用不了）：${got.problem}`,
      };
    }
    task.ag = got.ag;
    task.strictResume = true; // 续跑要求「上下文真的接上」：恢复失败要报错，不能静默换空会话
    const fromComputer = task.fromComputer === true;
    task.fromComputer = false;
    const prefix =
      mode === "restart"
        ? "（daemon 重启过，会话已从磁盘接回；接着处理下面这条消息。）"
        : mode === "handoff" || fromComputer
          ? "（这个会话刚从电脑端交回 WeMind，接着下面这条消息继续。动手前先核对上下文里的进度，别重复已经做过的动作。）"
          : mode === "restored"
            ? "（这条任务之前已结束，现在从历史恢复；先根据上下文确认进度，再处理下面这条消息。）"
            : `（这条任务上一轮没跑完就中断了，现在续跑；上下文按会话恢复。动手前先核对上一步是否已经产生副作用，避免重复。）${recapForResume(task.lastOutput)}`;
    task.restored = false;
    // 续跑提示是系统附注，不是用户原话：有 meta 时放进 notes，历史里 input_text 仍只存原话。
    const resumeMeta: TaskMessageMeta | undefined = meta
      ? { ...meta, notes: [prefix, ...(meta.notes ?? [])] }
      : undefined;
    startTask(task, meta ? instruction : `${prefix}\n${instruction}`, images, resumeMeta);
    if (mode === "restart") {
      // 上一轮完整结束、只是进程被重启带走：会话恢复就够了，不提「可能重复动作」。
      return {
        ok: true,
        text: `⏳ 正在接回 #${task.id} 号任务的会话（${got.ag.name}）。`,
      };
    }
    if (mode === "restored" || mode === "handoff" || fromComputer) {
      return {
        ok: true,
        text: `⏳ 正在按 #${task.id} 号任务继续（${got.ag.name}）。`,
      };
    }
    return {
      ok: true,
      text: `⏳ 正在按 #${task.id} 号任务续跑（${got.ag.name}）。上一步可能已经改过文件或发过请求，核对时注意别重复动作。`,
    };
  }

  /**
   * 把用户消息送给任务。`id` 给定时只作用于那条任务；不给时：唯一一条 → 它；多条 → 回编号提示（不猜）。
   * 返回要额外回复的文案（空字符串＝只推给了任务，不需要额外答复）。
   * `ackId`（本地命令）：非空返回文案也回一份给 CLI——「没有 #9 号任务」这种话不能只进 daemon 日志。
   */
  async function injectTask(
    to: string,
    text: string,
    id?: number,
    ackId?: string,
    opts: {
      /** 随本轮一起到达的图片（收件人模式重组后的附件）。 */
      images?: PromptImage[];
      /** 目标确定后回调其编号（收件人模式据此把指针指向这条任务）。 */
      onTaskId?: (id: number) => void;
      /** worker/brain 协作消息的来源、幂等键和是否需要回执。 */
      meta?: TaskMessageMeta;
      /** worker 的协作消息不再额外给用户推一条「已记下」。 */
      silent?: boolean;
      onDelivery?: (delivery: InjectDelivery) => void;
      /** 目标存在但续跑失败（agent 不可用等）时报告 internal_error；调用方不能把它误报成 task_not_found。 */
      onFailure?: (code: "task_not_found" | "internal_error") => void;
      /**
       * 是否真的交到了任务手里。返回值里既有错误也有人话回执（如「正在续跑」），
       * 调用方不能靠「返回值非空」判断失败——收件人模式要靠这个标记决定是否续期、记 WARN。
       */
      onOutcome?: (ok: boolean) => void;
    } = {},
  ): Promise<string> {
    const done = (r: string, ok: boolean): string => {
      opts.onOutcome?.(ok);
      ackIf(ackId, r);
      return r;
    };
    const ok = (r: string): string => done(r, true);
    const fail = (r: string): string => done(r, false);
    const live = liveTasks(to);
    const intr = interruptedTasks(to);
    const body = (text ?? "").trim();
    if (!body && !opts.images?.length) return fail("要回给任务的内容是空的。");
    const meta: TaskMessageMeta | undefined = opts.meta
      ? {
          ...opts.meta,
          messageId: opts.meta.messageId || randomUUID(),
          createdAt: opts.meta.createdAt || Date.now(),
          expectsReply: opts.meta.expectsReply === true,
        }
      : undefined;
    let target: Task | undefined;
    if (id !== undefined) {
      target = tasks.get(id);
      if (!target || target.userId !== to) return fail(taskNotFoundMessage(to, id));
    } else {
      const awaiting = live.filter((t) => t.status === "waiting");
      // 「谁在等就喂谁」优先于「只有一条就喂它」：一条 running + 一条 waiting 时，无前缀消息显然是回给在等的那条
      if (awaiting.length === 1) target = awaiting[0];
      else if (live.length === 1) target = live[0];
      else if (live.length === 0) {
        if (intr.length > 1)
          return fail(
            `有 ${intr.length} 条「待继续」的任务，请指明编号：${intr.map((t) => `#${t.id}`).join("、")}（写法：\`#${intr[0].id} 继续\`；不要了就「结束任务 ${intr[0].id}」）。`,
          );
        if (intr.length === 0) return fail("");
        target = intr[0];
      } else {
        const rows = live.map((t) => `#${t.id} [${t.agent}] ${STATUS_LABEL[t.status]}`).join("  ");
        return fail(
          `有 ${live.length} 条任务正在运行，请指明要回给哪条：「#<编号> 正文」。\n${rows}`,
        );
      }
    }

    const task = target!;
    if (task.status === "on_computer") {
      return fail(
        `#${task.id} 已转电脑继续，微信这边不处理它的消息。要清掉记录发「结束任务 ${task.id}」，或在电脑上做完后用 wemind_task_handoff 交回来。`,
      );
    }
    opts.onTaskId?.(task.id);
    const sender = meta?.fromTaskId ? tasks.get(meta.fromTaskId) : undefined;
    const senderSummary = sender?.summary?.replace(/…$/, "").trim();
    const senderLabel = meta?.fromTaskId
      ? sender && sender.userId === task.userId && senderSummary
        ? `#${meta.fromTaskId}（${taskSummary(senderSummary, 32)} · ${sender.agent} · ${STATUS_LABEL[sender.status]}）`
        : `#${meta.fromTaskId}`
      : "";
    const replyLine = meta?.fromTaskId
      ? `${meta.expectsReply ? "需要回复，用 " : "回信："}task-reply ${meta.fromTaskId} "…" --from ${task.id} --json`
      : "";
    const messageText = meta?.fromTaskId
      ? `[协作消息 ${meta.messageId} 来自 ${senderLabel}]\n${replyLine}\n${body}`
      : body;
    const resume = (mode?: "restart" | "restored"): string => {
      const effective = task.fromComputer ? "handoff" : mode;
      const r = resumeTask(task, messageText, opts.images, effective, meta);
      if (!r.ok) {
        opts.onFailure?.("internal_error");
        return fail(r.text);
      }
      return ok(r.text);
    };
    const deliver = async (): Promise<string> => {
      if (tasks.get(task.id) !== task) return fail(`没有 #${task.id} 号任务。`);
      if (
        task.status === "running" &&
        !opts.images?.length &&
        task.conn &&
        typeof task.conn.steer === "function"
      ) {
        // 与大脑同一套：先试 `_session/steering` 插进当前回合；没插进去再走排队/续跑兜底。
        const outcome = await task.conn.steer(messageText, task.key);
        if (outcome === "injected") {
          const handle = activeTurns.get(`task:${task.id}`);
          for (const inbound of inboundsFromMeta(task, body, meta ?? undefined))
            handle?.recordInbound(inbound);
          opts.onDelivery?.("steered");
          return ok("");
        }
        if (tasks.get(task.id) !== task) return fail(`没有 #${task.id} 号任务。`);
      }
      if (task.status === "interrupted") {
        opts.onDelivery?.("resumed");
        return resume();
      }
      if (task.status === "waiting" && task.injectResolver) {
        const r = task.injectResolver;
        task.injectResolver = undefined;
        opts.onDelivery?.("immediate");
        r({ text: messageText, images: opts.images, ...(meta ? { meta } : {}) });
        return ok("");
      }
      if (task.status === "waiting") {
        // 恢复出来或重启后等待中的任务没有内存里的回调，也没有循环在跑：拉进程 + 恢复会话后再发。
        // 恢复出来的任务用中性「历史恢复」提示，不冒充中断/重启。
        opts.onDelivery?.("resumed");
        return resume(task.restored ? "restored" : "restart");
      }
      (task.pendingInjects ??= []).push({
        text: messageText,
        images: opts.images,
        ...(meta ? { meta } : {}),
      }); // running 期间：按序累积，等这一步跑完一并处理（不覆盖前一条）
      opts.onDelivery?.("queued");
      if (!opts.silent) push(to, `📝 已记下给 #${task.id} 的补充，等当前这步做完就处理。`);
      return ok("");
    };
    // 同一任务的消息按到达顺序投递：第一条还在试插话时，第二条不能抢先排队/插话。
    const prev = injectChains.get(task) ?? Promise.resolve();
    const run = prev.then(deliver, deliver);
    injectChains.set(
      task,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** 读 worker 会话表；文件坏了先备份再当空表用。 */
  function readWorkerSessionMap(): Record<string, string> {
    const file = workerSessionMapPath(storeDir);
    try {
      return readSessionMapStrict(file);
    } catch (e) {
      const backup = backupCorruptSessionMap(file);
      log.warn(
        `worker 会话表读不了，已${backup ? `备份到 ${backup}` : "放弃"}：${e instanceof Error ? e.message : String(e)}`,
      );
      return {};
    }
  }

  /** 任务绑定的会话 ID：优先内存/任务字段，兜底读 worker-sessions.json（旧任务靠它）。 */
  function sessionIdForTask(task: Task): string | undefined {
    if (task.sessionId) return task.sessionId;
    const live = task.conn?.sessionIdOf?.(task.key);
    if (live) return live;
    const map = readWorkerSessionMap();
    return map[sessionKey(task.agent, task.key)];
  }

  /** 会话 ID 只允许安全字符：它会被拼进用户复制的恢复命令，不能让元字符/选项混进来。 */
  const SAFE_SESSION_ID = /^[A-Za-z0-9_][A-Za-z0-9._:@/+=-]{0,511}$/;

  function isSafeSessionId(sid: string): boolean {
    return SAFE_SESSION_ID.test(sid);
  }

  const HANDOFF_SETTLE_TIMEOUT_MS = 10_000;

  function settleComputerHandoff(task: Task): void {
    if (task.computerHandoffPending) task.computerHandoffSettled = true;
    const waiters = task.computerSettleWaiters;
    task.computerSettleWaiters = undefined;
    for (const wake of waiters ?? []) wake();
  }

  /** 等旧 worker 结算；超时返回 timeout，避免 worker 不响应时微信消息处理永久挂起。 */
  function waitForComputerSettle(task: Task): Promise<"settled" | "timeout"> {
    if (task.computerHandoffSettled) return Promise.resolve("settled");
    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onSettle = () => finish("settled");
      const finish = (result: "settled" | "timeout") => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (result === "timeout") {
          const list = task.computerSettleWaiters;
          if (list) {
            const idx = list.indexOf(onSettle);
            if (idx >= 0) list.splice(idx, 1);
          }
        }
        resolve(result);
      };
      timer = setTimeout(() => finish("timeout"), HANDOFF_SETTLE_TIMEOUT_MS);
      (task.computerSettleWaiters ??= []).push(onSettle);
    });
  }

  function handoffTimeoutText(task: Task): string {
    return `⏳ 任务 #${task.id} 的旧 worker 还没停下来，先别在电脑上打开同一会话；稍等几秒再发一次「电脑继续 ${task.id}」确认。`;
  }

  /** 等待结算并确认任务还在后，统一清理状态并返回恢复命令；任务已删则绝不 persist/emit 成功。 */
  function completeComputerHandoff(
    task: Task,
    id: number,
    done: (r: string, ok?: boolean) => string,
  ): string {
    if (tasks.get(id) !== task) {
      return done(`🛑 任务 #${id} 已经结束，没有可继续的会话。`);
    }
    task.computerHandoffPending = false;
    task.computerHandoffSettled = false;
    task.stopping = false;
    task.stoppedAt = undefined;
    task.alarm = 0;
    persist();
    emitState();
    log.info(
      `task ${task.id} 已转回电脑继续（session=${sessionIdForTask(task) ?? ""}, agent=${task.agent}）`,
    );
    return done(`🖥️ 任务 #${id} 已转回电脑继续，微信这边先停着。\n${localResumeText(task)}`, true);
  }

  /** 在电脑上续跑这个会话的命令/提示。 */
  function localResumeText(task: Task): string {
    const sid = sessionIdForTask(task);
    if (!sid) {
      return "这条任务还没记录会话 ID，暂时没法在电脑上接着做；先让它在微信里跑一轮，再来转回电脑。";
    }
    if (!isSafeSessionId(sid)) {
      const lines = [
        "这条任务的会话 ID 含特殊字符，没法安全地拼出恢复命令；请在电脑上用对应 agent 的「恢复会话」功能打开它。",
      ];
      if (task.cwd) lines.push(`工作目录：${task.cwd}`);
      lines.push("电脑上继续时微信端不会同时跑同一个会话；做完后再用 wemind_task_handoff 交回来。");
      return lines.join("\n");
    }
    const got = resolveTaskAgent(task.agent);
    const tpl = got.ok ? got.ag.resumeCommand?.trim() : undefined;
    let cwd = task.cwd;
    if (!cwd) {
      try {
        cwd = getSessionCwd(task.agent, sid, storeDir);
      } catch {
        /* 读不到 cwd 就直接用 resident cwd 兜底 */
      }
    }
    const lines = ["在电脑上接着做："];
    if (cwd) lines.push(`工作目录：${cwd}`);
    if (tpl) {
      lines.push(`运行：${tpl.replace(/\{sessionId\}/g, sid)}`);
    } else {
      lines.push(`用 ${task.agent} 的「恢复会话」功能打开这个会话：`);
      lines.push(`会话 ID：${sid}`);
      if (!cwd) lines.push(`工作目录：${effectiveWorkerCwd()}`);
    }
    lines.push("电脑上继续时微信端不会同时跑同一个会话；做完后再用 wemind_task_handoff 交回来。");
    return lines.join("\n");
  }

  type HandoffTaskInput = {
    sessionId: string;
    agent?: string;
    cwd?: string;
    summary?: string;
    origin?: "brain" | "user" | "mcp" | "cli";
  };

  type HandoffTaskResult =
    | { ok: true; taskId: number; reused: boolean; text: string }
    | { ok: false; code: "invalid_argument" | "task_busy"; text: string };

  /** 移交任务还没在 WeMind 跑过回合：最近结果先放移交说明，第一轮微信回复后会被正常结果覆盖。 */
  function handoffNote(text: string): string {
    return `📥 已从电脑端交给 WeMind：${text}\n等待在微信里发消息继续。`;
  }

  /** 电脑上的本地 Agent 把会话交给 WeMind：只接回会话、停在「等你回复」，不自动开跑。 */
  function handoffTask(to: string, input: HandoffTaskInput): HandoffTaskResult {
    const sid = String(input.sessionId ?? "").trim();
    if (!sid) return { ok: false, code: "invalid_argument", text: "session_id 不能为空。" };
    if (!isSafeSessionId(sid))
      return {
        ok: false,
        code: "invalid_argument",
        text: "session_id 格式不对（只能包含字母、数字和 . _ - : @ / + =，且以字母、数字或下划线开头，最长 512 个字符）。",
      };
    const got = resolveTaskAgent(input.agent);
    if (!got.ok)
      return { ok: false, code: "invalid_argument", text: `agent 用不了：${got.problem}` };
    const ag = got.ag;
    const cwd = input.cwd?.trim() || undefined;
    const summary = input.summary?.trim() ? taskSummary(input.summary.trim(), 80) : undefined;
    // pi-acp 第一次恢复本地 pi 会话会同步扫描全部会话文件找路径；提前登记映射，避免扫描阻塞到恢复超时。
    if (ag.name === "pi") {
      try {
        const reg = registerPiAcpSessionMap(sid);
        if (reg) log.info(`task handoff: pi-acp session map ready (${sid})`);
        else log.warn(`task handoff: 未能预登记 pi-acp 会话映射（${sid}），首次恢复可能较慢`);
      } catch (e) {
        log.warn(`task handoff: 预登记 pi-acp 会话映射失败（${sid}）: ${String(e)}`);
      }
    }
    const same = [...tasks.values()]
      .filter((t) => t.userId === to && t.agent === ag.name && sessionIdForTask(t) === sid)
      .sort((a, b) => a.id - b.id);
    // 只有 WeMind 正在跑或马上要跑的会话不能接：等待回复的任务没有 worker 在写，可以原地覆盖复用。
    const busy = same.find((t) => t.status === "running" || t.status === "pending");
    if (busy) {
      return {
        ok: false,
        code: "task_busy",
        text: `这个会话正在任务 #${busy.id} 里（${STATUS_LABEL[busy.status]}）。先在微信里停止/结束它，再交回来。`,
      };
    }
    // 同一会话已有「待电脑继续」「待继续」或「等你回复」记录时复用原编号：否则两条任务会指向同一个会话，
    // 之后「全部继续」/`#N 继续` 可能同时拉起两个 worker 写同一个会话文件。
    const parked =
      same.find((t) => t.status === "on_computer") ??
      same.find((t) => t.status === "interrupted") ??
      same.find((t) => t.status === "waiting");
    const id = parked ? parked.id : takeNextId(store, to);
    const key = taskKeyOf(id, to);
    try {
      const map = readWorkerSessionMap();
      touchSessionMapEntry(map, sessionKey(ag.name, key), sid);
      writeSessionMap(workerSessionMapPath(storeDir), map);
      if (cwd) setSessionCwd(ag.name, sid, cwd, storeDir);
    } catch (e) {
      return {
        ok: false,
        code: "invalid_argument",
        text: `会话映射写不了：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (parked) {
      parked.status = "waiting";
      parked.ag = ag;
      parked.sessionId = sid;
      parked.fromComputer = true;
      parked.restored = false;
      parked.strictResume = false;
      parked.stopping = false;
      parked.stoppedAt = undefined;
      parked.alarm = 0;
      if (cwd) parked.cwd = cwd;
      if (summary) parked.summary = summary;
      if (input.origin) parked.origin = input.origin;
      // 交回的任务沿用原编号、轮次和首次开始时间；没有开始时间时以移交时刻兜底。
      if (!parked.startedAt) parked.startedAt = Date.now();
      parked.lastOutput = handoffNote(parked.summary ?? `电脑端会话 ${sid.slice(0, 8)}`);
      persist();
      emitState();
      log.info(
        `task ${parked.id} handed off from computer (session=${sid}, agent=${ag.name}, reused)`,
      );
      return {
        ok: true,
        taskId: parked.id,
        reused: true,
        text: `✅ 已把 #${parked.id} 号任务接回 WeMind（${ag.name}）。\n状态：等你回复。微信里直接发消息就会接着这个会话继续，不会自动开跑。\n电脑端这个会话请停掉（关闭或不要再发消息），不要两边同时写同一个会话。`,
      };
    }
    const finalSummary = summary ?? taskSummary(`电脑端会话 ${sid.slice(0, 8)}`, 80);
    const task: Task = {
      id,
      userId: to,
      agent: ag.name,
      key,
      status: "waiting",
      turns: 0,
      // 以移交时刻作为任务在 WeMind 的开始时间；第一轮在微信继续时不再重置，列表时长不再为空。
      startedAt: Date.now(),
      lastOutput: handoffNote(finalSummary),
      ag,
      cwd,
      sessionId: sid,
      fromComputer: true,
      summary: finalSummary,
      ...(input.origin ? { origin: input.origin } : {}),
    };
    tasks.set(task.id, task);
    persist();
    emitState();
    log.info(`task ${task.id} handed off from computer (session=${sid}, agent=${ag.name})`);
    return {
      ok: true,
      taskId: task.id,
      reused: false,
      text: `✅ 已交给 WeMind：#${task.id} 号任务（${ag.name}）。\n状态：等你回复。微信里直接发消息就会接着这个会话继续，不会自动开跑。\n电脑端这个会话请停掉（关闭或不要再发消息），不要两边同时写同一个会话。`,
    };
  }

  /** 微信「电脑继续 <编号>」：停在当前这一步、保留记录，把会话交回电脑继续。 */
  async function handoffToComputer(to: string, id: number, ackId?: string): Promise<string> {
    const done = (r: string, _ok = false): string => {
      ackIf(ackId, r);
      return r;
    };
    const task = tasks.get(id);
    if (!task || task.userId !== to) return done(taskNotFoundMessage(to, id));
    if (task.status === "on_computer") {
      if (task.computerHandoffPending) {
        // 上一次「电脑继续」还在等旧 worker 退出：这次也要等，不能直接给恢复命令。
        const waited = await waitForComputerSettle(task);
        if (tasks.get(id) !== task) {
          return done(`🛑 任务 #${id} 已经结束，没有可继续的会话。`);
        }
        if (waited === "timeout") return done(handoffTimeoutText(task));
        return completeComputerHandoff(task, id, done);
      }
      return done(`🖥️ 任务 #${id} 已经是「待电脑继续」。\n${localResumeText(task)}`, true);
    }
    if (task.status === "pending")
      return done(`任务 #${id} 还没开始跑，没有可恢复的会话。要取消发「结束任务 ${id}」。`);
    const sid = sessionIdForTask(task);
    if (!sid) {
      return done(
        `任务 #${id} 还没记录会话 ID，暂时没法在电脑上继续；先让它在微信里跑一轮，再来转回电脑。`,
      );
    }
    task.sessionId = sid;
    task.fromComputer = false;
    if (task.status === "running") {
      // 先挂等待者再发停止信号：runTask 收尾真正 drop/release 进程后再唤醒，
      // 避免恢复命令在旧 worker 还没退出时就被用户粘贴执行，造成同一会话双写。
      task.computerHandoffPending = true;
      task.computerHandoffSettled = false;
      const settled = waitForComputerSettle(task);
      task.status = "on_computer";
      task.stopping = true;
      task.stoppedAt = Date.now();
      persist();
      emitState();
      const viaKernel = activeTurns.stop(`task:${task.id}`, "stop");
      const viaConn = !viaKernel && task.conn?.cancelTurn(task.key);
      if (!viaKernel && !viaConn && task.conn) {
        // 既没有内核回合也没有可取消连接：强制丢掉连接，让 runTask 的本轮尽快以失败/停止收尾。
        try {
          if (typeof task.conn.detachSession === "function") task.conn.detachSession(task.key);
        } finally {
          drop(task.conn);
          task.conn = undefined;
        }
      }
      const waited = await settled;
      if (tasks.get(id) !== task) {
        return done(`🛑 任务 #${id} 已经结束，没有可继续的会话。`);
      }
      if (waited === "timeout") {
        // 超时也不能给恢复命令：先强制结束旧 worker，状态保留 on_computer，让用户稍后再确认。
        const conn = task.conn;
        if (conn) {
          try {
            if (typeof conn.detachSession === "function") conn.detachSession(task.key);
          } catch {
            /* best-effort */
          }
          try {
            drop(conn);
          } catch {
            /* best-effort */
          }
          task.conn = undefined;
        }
        return done(handoffTimeoutText(task));
      }
      return completeComputerHandoff(task, id, done);
    }
    if (task.status === "waiting") {
      task.status = "on_computer";
      const resolver = task.injectResolver;
      if (resolver) {
        task.injectResolver = undefined;
        resolver(null);
      }
    } else if (task.status === "interrupted") {
      task.status = "on_computer";
    }
    return completeComputerHandoff(task, id, done);
  }

  /** 结束任务：停 worker、清状态、唤醒退出循环。`id` 缺省＝唯一那条；`"all"`＝全部（连「待继续」的记录一起清）；数组＝结束多条。 */
  function listIds(ids: number[]): string {
    return ids.map((id) => `#${id}`).join("、");
  }

  /** 删掉「待继续」的记录（进程本来就不在了，只需清表 + 落盘）。 */
  function purgeInterrupted(list: Task[]): number[] {
    const purged: number[] = [];
    for (const t of list) {
      tasks.delete(t.id);
      removeStoredTask(store, t.id);
      settleComputerHandoff(t);
      purged.push(t.id);
    }
    return purged;
  }

  function stopOne(
    to: string,
    id?: number | "all",
    ackId?: string,
    opts: {
      onOutcome?: (ok: boolean) => void;
      /** 实际停掉的任务编号（含顺带取消的 pending），供调用方清理媒体/暂存。 */
      onStopped?: (ids: number[]) => void;
    } = {},
    mode: "stop" | "end" = "end",
  ): string {
    // stop：只叫停这一轮（中止本轮信号 → 发 `session/cancel`，不杀进程、不重建、不删记录，会话保留，之后直接发消息就能接着干）。
    // end：老行为——杀掉进程并删掉记录（「待继续」的一起清）。
    const stopping = mode === "stop";
    const stopped: number[] = [];
    const done = (r: string, ok = false): string => {
      opts.onOutcome?.(ok);
      if (ok) opts.onStopped?.([...stopped]);
      ackIf(ackId, r);
      return r;
    };
    const live = liveTasks(to);
    const intr = interruptedTasks(to);
    const pending = pendingTasks(to);
    const onComputer = [...tasks.values()]
      .filter((t) => t.userId === to && t.status === "on_computer")
      .sort((a, b) => a.id - b.id);
    if (id === undefined && live.length === 0 && pending.length === 0) {
      // daemon 重启后内存无任务，但 task-state.json 可能残留 active/waiting（幽灵任务）→ 仍要写入磁盘 idle
      persist();
      emitState();
      const hints: string[] = [];
      if (intr.length)
        hints.push(
          `有 ${intr.length} 条「待继续」的任务记录（回「#<编号> 继续」接着运行，或「结束任务 <编号>」清掉）。`,
        );
      if (onComputer.length)
        hints.push(
          `有 ${onComputer.length} 条「待电脑继续」的任务记录（发「电脑继续 <编号>」看如何接着做，或「结束任务 <编号>」清掉）。`,
        );
      return done(`当前没有正在运行的任务。${hints.join("")}`);
    }
    if (id === undefined && live.length > 1) {
      const rows = live.map((t) => `#${t.id} [${t.agent}] ${STATUS_LABEL[t.status]}`).join("  ");
      return done(
        stopping
          ? `有 ${live.length} 条任务正在运行，请指明编号（「停止任务 <编号>」），或「全部停止」。\n${rows}`
          : `有 ${live.length} 条任务正在运行，请指明编号（「结束任务 <编号>」），或「结束全部任务」。\n${rows}`,
      );
    }
    if (id === undefined && live.length === 0 && pending.length > 1) {
      const rows = pending.map((t) => `#${t.id} [${t.agent}] 待开始`).join("  ");
      return done(
        `有 ${pending.length} 条任务还没开始，请指明编号（「${stopping ? "停止任务" : "结束任务"} <编号>」）。\n${rows}`,
      );
    }

    const pendingTargets =
      id === "all" ? pending : id === undefined ? pending : pending.filter((t) => t.id === id);
    const targets =
      id === "all" ? live : id === undefined ? live.slice(0, 1) : live.filter((t) => t.id === id);
    for (const t of pendingTargets) {
      t.onHeldCancel?.();
      tasks.delete(t.id);
      removeStoredTask(store, t.id);
      stopped.push(t.id);
    }
    if (!targets.length && !pendingTargets.length) {
      if (stopping) {
        // 停止只对「正在跑的那一轮」有意义：等回复的、待继续的本来就没有回合在跑。
        if (id === undefined || id === "all") return done("当前没有正在运行的任务。");
        const t = tasks.get(id);
        if (t && t.userId === to && t.status === "interrupted")
          return done(
            `#${id} 是「待继续」（上次没跑完），现在没有在跑的回合——直接发消息就能接着干。`,
          );
        if (t && t.userId === to && t.status === "on_computer")
          return done(
            `#${id} 已转电脑继续，微信这边没有在跑的回合。要清掉记录发「结束任务 ${id}」。`,
          );
        return done(`没有 #${id} 号正在运行的任务。发「任务列表」看现有编号。`);
      }
      if (id === undefined) return done("当前没有正在运行的任务。");
      if (id === "all") {
        // 「结束全部任务」要连「待继续 / 待电脑继续」的记录一起清：否则用户以为收完了，列表里还挂着一串
        const purged = purgeInterrupted([...intr, ...onComputer]);
        if (!purged.length)
          return done("没有要结束的任务：当前没有正在运行的任务，也没有待继续的。");
        stopped.push(...purged);
        persist();
        emitState();
        return done(
          onComputer.length
            ? `🧹 已清掉 ${purged.length} 条任务记录（含「待电脑继续」：${listIds(onComputer.map((t) => t.id))}）。`
            : `🧹 已清掉 ${purged.length} 条待继续的任务记录（${listIds(purged)}）。`,
          true,
        );
      }
      const t = tasks.get(id);
      if (t && t.userId === to && t.status === "interrupted") {
        tasks.delete(id);
        removeStoredTask(store, id);
        stopped.push(id);
        persist();
        emitState();
        return done(
          `🧹 已清掉 #${id} 号任务的记录（它没有完成，之后不会再出现在任务列表里）。`,
          true,
        );
      }
      if (t && t.userId === to && t.status === "on_computer") {
        tasks.delete(id);
        removeStoredTask(store, id);
        settleComputerHandoff(t);
        stopped.push(id);
        persist();
        emitState();
        return done(`🧹 已清掉 #${id} 号任务的记录（电脑端的会话不受影响）。`, true);
      }
      return done(`没有 #${id} 号正在运行的任务。发「任务列表」看现有编号。`);
    }

    const skipped: number[] = [];
    for (const t of targets) {
      if (stopping) {
        // 中止本轮的停止信号（`worker-acp.ts` 的 `cancelTurn`）：不杀进程、不删记录、不重建，会话保留。
        // 中止当刻就判定停下（`TurnStoppedError`），不用等 agent 回包——所以回执可以直说「已停」。
        const viaKernel = t.status === "running" && activeTurns.stop(`task:${t.id}`, "stop");
        const viaConn = !viaKernel && t.status === "running" && t.conn?.cancelTurn(t.key);
        if (viaKernel || viaConn) {
          t.stopping = true;
          t.stoppedAt = Date.now();
          stopped.push(t.id);
          persist();
          emitState();
        } else skipped.push(t.id);
        continue;
      }
      const wasWaiting = t.status === "waiting";
      tasks.delete(t.id); // 先删：循环里的 `tasks.get(id) !== task` 据此感知被停
      stopped.push(t.id);
      if (t.injectResolver) {
        const r = t.injectResolver;
        t.injectResolver = undefined;
        r(null);
      }
      const conn = t.conn;
      if (conn) {
        // 结束任务只断开内存绑定：磁盘上的会话映射和 cwd 保留，之后可按聊天记录恢复。
        try {
          if (typeof conn.detachSession === "function") conn.detachSession(t.key);
        } finally {
          if (wasWaiting) release(conn); // 等回复的任务进程是干净的 → 留着复用
          else drop(conn); // 正在跑的那条：回合没法「优雅取消」，只能杀掉（正在做的动作就此作罢）
          t.conn = undefined;
        }
      }
    }
    persist();
    emitState();
    if (!targets.length) {
      if (id === "all") {
        const purged = purgeInterrupted([...intr, ...onComputer]);
        stopped.push(...purged);
        if (purged.length) {
          persist();
          emitState();
        }
        const extra = purged.length
          ? ` 另清掉 ${purged.length} 条待继续/待电脑继续的记录（${listIds(purged)}）。`
          : "";
        return done(
          `🛑 已取消 ${pendingTargets.length} 条还没开始的任务，当前没有正在运行的任务。${extra}`,
          true,
        );
      }
      return done(
        pendingTargets.length === 1
          ? `🧹 已取消 #${pendingTargets[0].id} 号任务（还没开始）。`
          : `🧹 已取消 ${pendingTargets.length} 条还没开始的任务。`,
        true,
      );
    }
    if (stopping) {
      const okPart = stopped.length
        ? `🛑 已停 ${stopped.length === 1 ? `#${stopped[0]}` : `${stopped.length} 条任务（${listIds(stopped)}）`}（回到「等你回复」，直接发消息就能接着干）。`
        : "";
      const skipPart = skipped.length
        ? `${skipped.map((n) => `#${n}`).join("、")} 没有在跑的回合（正等你回复），不用停止——直接发消息就能接着干。`
        : "";
      const pendPart = pendingTargets.length
        ? `🧹 已取消 ${pendingTargets.length} 条还没开始的任务。`
        : "";
      return done(
        [okPart, skipPart, pendPart].filter(Boolean).join("\n") || "当前没有正在运行的任务。",
        stopped.length > 0,
      );
    }
    if (id === "all") {
      const purged = purgeInterrupted([...intr, ...onComputer]);
      stopped.push(...purged);
      const extra = purged.length
        ? `\n🧹 另清掉 ${purged.length} 条待继续/待电脑继续的记录（${listIds(purged)}）。`
        : "";
      const held = pendingTargets.length
        ? `，并取消 ${pendingTargets.length} 条还没开始的任务`
        : "";
      return done(
        `🛑 已结束全部任务（${targets.length} 条${held}），当前没有正在运行的任务。${extra}`,
        true,
      );
    }
    const one = targets[0];
    return done(targets.length === 1 ? `🛑 任务 #${one.id} 已结束。` : "🛑 任务已结束。", true);
  }

  /** 结束多条：逐条走单条逻辑，合一条回执（成功的汇总计数，失败的逐行附上原因）。 */
  function stopTask(
    to: string,
    id?: number | "all" | number[],
    ackId?: string,
    opts: {
      onOutcome?: (ok: boolean) => void;
      onStopped?: (ids: number[]) => void;
    } = {},
    mode: "stop" | "end" = "end",
  ): string {
    if (!Array.isArray(id)) return stopOne(to, id, ackId, opts, mode);
    const ids = [...new Set(id)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
    // 调用方已经决定「这是一批编号」：过滤后为空不能再回落成「结束唯一那条」。
    if (!ids.length) {
      const text = "没有可结束的编号：写成 1,3 或 2-5。";
      opts.onOutcome?.(false);
      ackIf(ackId, text);
      return text;
    }
    const okIds: number[] = [];
    const stoppedIds: number[] = [];
    const notes: string[] = [];
    for (const one of ids) {
      let ok = false;
      const r = stopOne(
        to,
        one,
        undefined,
        {
          onOutcome: (v) => {
            ok = v;
          },
          onStopped: (ids) => stoppedIds.push(...ids),
        },
        mode,
      );
      if (ok) okIds.push(one);
      else if (!notes.includes(r)) notes.push(r);
    }
    const verb = mode === "stop" ? "已停" : "已结束";
    const text =
      [okIds.length ? `🛑 ${verb} ${okIds.length} 条任务（${listIds(okIds)}）。` : "", ...notes]
        .filter(Boolean)
        .join("\n") || "当前没有正在运行的任务。";
    opts.onOutcome?.(okIds.length > 0);
    opts.onStopped?.(stoppedIds);
    ackIf(ackId, text);
    return text;
  }

  /** 测试用：清空内存任务表与写入磁盘路径（不写入磁盘、不杀进程由调用方决定）。 */
  function resetTasksForTest(dir?: string): void {
    tasks.clear();
    restoreInFlight.clear();
    store = emptyTaskStore();
    if (dir) storeDir = dir;
  }

  /**
   * 「全部继续」：把「待继续」（interrupted）的任务全部恢复运行。
   * 在跑/等回复的不动——它们本来就在，不需要再动。
   * 单条失败不影响其它条：逐条记结果，回执里分开报。
   */
  async function resumeAllInterrupted(to: string): Promise<string> {
    const stopped = interruptedTasks(to);
    if (!stopped.length) return "没有「待继续」的任务。正在运行和等你回复的任务都不受影响。";
    const started: number[] = [];
    const failed: number[] = [];
    for (const t of stopped) {
      await injectTask(to, "继续", t.id, undefined, {
        onOutcome: (ok) => (ok ? started : failed).push(t.id),
      });
    }
    if (!started.length)
      return `这 ${stopped.length} 条都没能恢复运行。看看日志，或逐条用「#编号 继续」再试一次。`;
    const parts = [
      `▶️ 已提交 ${started.length} 条任务继续运行：${started.map((id) => `#${id}`).join("、")}（能不能起来看随后的推送）`,
    ];
    if (failed.length)
      parts.push(`#${failed.join("、#")} 没能恢复运行。可以逐条用「#编号 继续」再试一次。`);
    parts.push(
      "（这几条同时运行，互不等待。看进展发「任务列表」；要给某条补一句话用「#编号 正文」，停某条用「结束任务 <编号>」，全停发「全部结束」。）",
    );
    return parts.join("\n");
  }

  function renderEndedCandidates(
    query: string | undefined,
    candidates: EndedTaskCandidate[],
    total: number,
  ): string {
    const q = query?.trim();
    const lines = [
      q
        ? `找到 ${total} 条可能匹配「${taskSummary(q, 40)}」的已结束任务：`
        : `最近结束的 ${total} 条任务（聊天记录里找到的）：`,
    ];
    for (const c of candidates) {
      const age = c.lastAt ? `${since(Date.now() - c.lastAt)}前` : "";
      lines.push(`#${c.taskId} · ${c.agent} · ${c.turns} 轮${age ? ` · ${age}` : ""}`);
      lines.push(`  ${taskSummary(c.summary, 90)}`);
      const latest = c.snippet.replace(/\s+/g, " ").trim();
      if (latest && latest !== c.summary.replace(/\s+/g, " ").trim())
        lines.push(`  最近：${taskSummary(latest, 70)}`);
    }
    lines.push(
      candidates.length
        ? `恢复哪条：发「恢复任务 <编号>」（例如：恢复任务 ${candidates[0]!.taskId}）。`
        : "",
    );
    if (total > candidates.length)
      lines.push(`还有 ${total - candidates.length} 条没显示，换更具体的关键词再搜。`);
    return lines.filter(Boolean).join("\n");
  }

  /** 校验并恢复一条已结束任务：只接回原会话，不自动运行，状态停在「等你回复」。 */
  function existingTaskHint(task: Task): string {
    if (task.status === "on_computer")
      return `#${task.id} 已转电脑继续，微信这边不接消息。要查恢复方式发「电脑继续 ${task.id}」；在电脑上继续后用 wemind_task_handoff 交回来。`;
    return `#${task.id} 还在任务列表里（${STATUS_LABEL[task.status]}），直接发消息就行，不用恢复。`;
  }

  async function restoreEndedCandidate(
    to: string,
    cand: EndedTaskCandidate,
    ackId?: string,
  ): Promise<string> {
    const existing = tasks.get(cand.taskId);
    if (existing && existing.userId === to) {
      const r = existingTaskHint(existing);
      ackIf(ackId, r);
      return r;
    }
    const flightKey = `${to}:${cand.taskId}`;
    let flight = restoreInFlight.get(flightKey);
    if (!flight) {
      flight = restoreEndedCandidateOnce(to, cand).finally(() => {
        restoreInFlight.delete(flightKey);
      });
      restoreInFlight.set(flightKey, flight);
    }
    const r = await flight;
    ackIf(ackId, r);
    return r;
  }

  async function restoreEndedCandidateOnce(to: string, cand: EndedTaskCandidate): Promise<string> {
    const got = resolveTaskAgent(cand.agent);
    if (!got.ok) {
      return `❌ 恢复失败：原 agent「${cand.agent}」现在用不了（${got.problem}）。`;
    }
    let cwd: string;
    try {
      const saved = getSessionCwd(got.ag.name, cand.sessionId, storeDir);
      cwd = usableSessionCwd(saved, effectiveWorkerCwd(), cand.sessionId);
    } catch (e) {
      return `❌ 恢复 #${cand.taskId} 号任务失败：${e instanceof Error ? e.message : String(e)}`;
    }
    const key = taskKeyOf(cand.taskId, to);
    let conn: WorkerConn | undefined;
    let ok = false;
    try {
      const acquired = await acquire(got.ag, cand.taskId, cwd);
      if (!acquired.ok) {
        return `❌ 恢复 #${cand.taskId} 号任务失败：${acquired.problem}`;
      }
      conn = acquired.conn;
      conn.setCwd(cwd);
      await conn.restoreSession(key, cand.sessionId, storeDir);
      ok = true;
    } catch (e) {
      return `❌ 恢复 #${cand.taskId} 号任务失败：${e instanceof Error ? e.message : String(e)}`;
    } finally {
      // 失败/超时的进程可能还卡在旧请求上：杀掉丢弃，绝不放回进程池给下一个任务复用。
      if (conn) {
        if (ok) release(conn);
        else drop(conn);
      }
    }
    const task: Task = {
      id: cand.taskId,
      userId: to,
      agent: got.ag.name,
      key,
      status: "waiting",
      turns: cand.turns,
      startedAt: cand.startedAt || Date.now(),
      summary: taskSummary(cand.summary, 80),
      cwd,
      ag: got.ag,
      restored: true,
      sessionId: cand.sessionId,
    };
    if (cand.snippet.trim()) task.lastOutput = cand.snippet.trim();
    if (
      cand.origin === "brain" ||
      cand.origin === "user" ||
      cand.origin === "mcp" ||
      cand.origin === "cli"
    )
      task.origin = cand.origin;
    tasks.set(task.id, task);
    persist();
    emitState();
    log.info(`task ${task.id} restored (session=${cand.sessionId}, agent=${task.agent})`);
    return `✅ 已恢复 #${task.id} 号任务（${task.agent}）。\n状态：等你回复。原会话已校验接回，不会自动运行；直接发消息就能接着做。`;
  }

  /**
   * 恢复已结束任务：带编号直接恢复；带关键词（或不带）只列候选，不自动挑一条。
   * 候选来自聊天记录库；单独 `#编号` 仍走「设收件人」，不经过这里。
   */
  async function restoreTask(
    to: string,
    id?: number,
    query?: string,
    ackId?: string,
  ): Promise<string> {
    const done = (r: string): string => {
      ackIf(ackId, r);
      return r;
    };
    if (id !== undefined) {
      const existing = tasks.get(id);
      if (existing && existing.userId === to) return done(existingTaskHint(existing));
    }
    const hist = openHistoryForRead(storeDir);
    if (!hist) return done("❌ 还没有聊天记录，找不到可恢复的已结束任务。");
    try {
      if (id !== undefined) {
        const cand = findEndedTaskById(hist, to, id);
        if (!cand)
          return done(
            `❌ 没有找到 #${id} 号已结束任务的记录。发「恢复任务 <关键词>」搜一搜，或「任务列表」看现有编号。`,
          );
        return await restoreEndedCandidate(to, cand, ackId);
      }
      const q = query?.trim();
      const activeIds = [...tasks.values()].filter((t) => t.userId === to).map((t) => t.id);
      const res = searchEndedTasks(hist, {
        userId: to,
        ...(q ? { query: q } : {}),
        activeTaskIds: activeIds,
      });
      if (!res.candidates.length) {
        return done(
          q
            ? `❌ 没有找到匹配「${taskSummary(q, 40)}」的已结束任务。可以换更短的关键词，或发「恢复任务」看最近结束的任务。`
            : "❌ 聊天记录里还没有已结束的任务可恢复。",
        );
      }
      return done(renderEndedCandidates(q, res.candidates, res.total));
    } finally {
      try {
        hist.close();
      } catch {
        /* 只读句柄关不掉无妨 */
      }
    }
  }

  return {
    configure,
    initTasks,
    liveTasks,
    pendingTasks,
    awaitingTasks,
    interruptedTasks,
    listTasks,
    findRecipientTask,
    hasRunningTask,
    runningTaskCount,
    hasActiveTask,
    taskPoolSummary,
    stripWorkerContextEcho,
    taskHints,
    renderTaskResult,
    renderTaskList,
    collabHint,
    composeTaskPrompt,
    taskSummary,
    taskNotFoundMessage,
    beginTask,
    cancelPendingTask,
    taskDigest,
    dispatchTask,
    taskKeyOf,
    providerIssue,
    recapForResume,
    injectTask,
    stopTask,
    resetTasksForTest,
    resumeAllInterrupted,
    restoreTask,
    handoffTask,
    handoffToComputer,
    localResumeText,
  };
}
