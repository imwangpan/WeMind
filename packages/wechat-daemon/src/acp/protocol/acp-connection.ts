import { handleReverseRequest } from "./acp-reverse.js";
import { waitForFrameQuiet } from "./acp-quiet.js";
import type { ResolvedAgent } from "../../agents/brain-agents.js";
import type { AcpProcess } from "./acp-process.js";
import { LineDecoder } from "../../shared/io/line-decoder.js";
import { usageOf, type Usage } from "../../shared/usage.js";

/**
 * ACP 连接的公共层（brain / worker 共用）：JSON-RPC 帧处理、请求超时、回合超时、模型与模式设置、回放静默。
 *
 * 进程生命周期与会话持久化**不在这里**：brain 是常驻单例 + 按用户 `brain-sessions.json`；worker 是每任务一条连接 + `worker-sessions.json`。
 * 两边真正会「各写一份然后漂移」的是协议细节（帧分类、空闲/首帧/硬上限、`session/set_config_mode` 等），所以只抽这一层。
 * 进程退出/重建时由调用方清自己的状态；这里只清 transport 与当前回合的拼接缓冲（`clearAcpTurn`）。
 */

export type AcpProgressEvent =
  | {
      type: "tool";
      /** start = 工具开始；end = 收到终态 tool_call_update（completed/failed/blocked）。 */
      phase?: "start" | "end";
      toolCallId?: string;
      status?: string;
      kind?: string;
      purpose?: string;
      title?: string;
      detail?: string;
    }
  // `text`：正文/思考的片段原文。聊天记录靠它还原"agent 当时写了什么"，旧消费方只看 type 不受影响。
  | { type: "answer"; text?: string }
  | { type: "thinking"; text?: string }
  | { type: "activity" };

/** 工具调用里能直接读懂的短参数：不同 agent 的 rawInput 形状不统一，按常见键取第一个。 */
const TOOL_DETAIL_KEYS = [
  "command",
  "cmd",
  "path",
  "file_path",
  "filePath",
  "query",
  "pattern",
  "url",
  "description",
] as const;

/** 进度里的工具描述要短：折行压成空格，超过 60 字截断，避免把整段命令/JSON 塞进微信。 */
function clipDetail(s: string): string | undefined {
  const text = s.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}

function toolDetail(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined;
  const rec = rawInput as Record<string, unknown>;
  for (const key of TOOL_DETAIL_KEYS) {
    const v = rec[key];
    if (typeof v === "string") {
      const detail = clipDetail(v);
      if (detail) return detail;
    }
  }
  return undefined;
}

export type AcpPending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  clear: () => void;
  method: string;
};

/** 一条连接的帧流状态：最近收帧时间 + 累计收帧序号（首帧/回放判定用）。 */
export type AcpTransportState = { lastFrameAt: number; frameSeq: number };

/**
 * agent 自报的上下文用量（`session/update` 里的 `usage_update`）：`used` 已用 token、`size` 上限。
 * 只有 agent 主动推才有；协议没有「查询当前用量」的接口，所以这是「最后一条帧」的值，不是实时值。
 * 形状定义在 `shared/usage.ts`（登记表、任务表共用同一份）。
 */
export type AcpUsage = Usage;

/** 当前回合的拼接缓冲与进度状态。 */
export type AcpTurnState = {
  assembling: Map<string, string[]>;
  currentOnProgress: ((ev: AcpProgressEvent) => void) | null;
  answerStarted: boolean;
  thoughtStarted: boolean;
  seenUpdateTypes: Set<string>;
  seenTools: Set<string>;
  endedTools: Set<string>;
  /** 在途工具：`tool_call` 进、终态 `tool_call_update` 出。空闲判据用它读「命令自己声明要跑多久」。 */
  inflightTools: Map<string, AcpInflightTool>;
  /** 本回合开始时间（beginAcpTurn 写入）；首帧/首字耗时都以它为基准。 */
  startedAt: number;
  /** 本回合收到第一帧的时间；0 = 还没收到（诊断用，不参与超时判定）。 */
  firstFrameAt: number;
  /** 本回合绑定的 sessionId；只统计这个会话的帧，避免并发会话互相污染。 */
  sessionId: string | null;
  /** 本回合收到的最后一条 `usage_update`（回合末读；会话级的值另由 host.onUsage 记）。 */
  lastUsage: AcpUsage | null;
};

/** 一条在途工具：开始时间 + 它自己声明的预期时长（没声明就是 undefined）。 */
export type AcpInflightTool = { startedAt: number; declaredMs?: number };

/** 给在途工具预留的余量：声明 300s 的命令，305s 收尾也算正常。 */
const INFLIGHT_MARGIN_MS = 30_000;

/**
 * 读工具参数里「这条命令自己说它要跑多久」。
 * pi 的 bash 用**秒**（真实会话里 20…900），别的 agent 可能直接给毫秒，所以小于 3600 的一律当秒。
 */
export function declaredToolTimeoutMs(rawInput: unknown): number | undefined {
  if (!rawInput || typeof rawInput !== "object") return undefined;
  const rec = rawInput as Record<string, unknown>;
  for (const key of ["timeout", "timeoutMs", "timeout_ms"] as const) {
    const v = rec[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) continue;
    const ms = key === "timeout" && v < 3600 ? v * 1000 : v;
    return Math.min(ms, 86_400_000);
  }
  return undefined;
}

export type AcpHost = {
  pending: Map<number, AcpPending>;
  turn: AcpTurnState;
  state: AcpTransportState;
  hasProcess(): boolean;
  /** 没有进程时 request/prompt 的拒绝文案（brain: no acp process；worker: no worker process）。 */
  noProcessMessage: string;
  nextId(): number;
  write(payload: Record<string, unknown>): void;
  /** 帧级诊断默认 INFO；协议错误/降级（ERROR 帧、模型或模式设置失败）显式传 WARN。 */
  log(message: string, level?: "info" | "warn" | "error"): void;
  /**
   * 各会话的启动摘要原文（pi-acp 的 `_meta.piAcp.startupInfo`）。
   * 它随 `session/new` 一起回来，随后被当作 `agent_message_chunk` 发一遍；这里记下来用于丢弃。
   */
  startupNotes?: Map<string, string>;
  /**
   * 会话级用量回调：`usage_update` 可能落在回合之外（`session/new` 之后、恢复会话回放时），
   * 所以按 sessionId 交出去，由调用方存「每个会话最近一条」，而不是只写当前回合。
   */
  onUsage?: (sessionId: string, usage: AcpUsage) => void;
};

/**
 * 记下 `session/new` 回包里的启动摘要。pi-acp 会先把这段（当前技能/上下文/扩展的路径清单）
 * 包在 `agent_message_chunk` 里发一次——那是给人看的启动信息，进微信就是噪声，还带本机绝对路径。
 * 只有 pi-acp 提供这个字段；其它 agent 拿不到就什么都不记。
 */
export function noteAcpStartupInfo(host: AcpHost, sessionId: string, res: unknown): void {
  const text = (res as { _meta?: { piAcp?: { startupInfo?: unknown } } } | undefined)?._meta?.piAcp
    ?.startupInfo;
  if (typeof text !== "string" || !text.trim()) return;
  (host.startupNotes ??= new Map()).set(sessionId, text);
}

/** 丢弃启动摘要本身；若它混在真回复前面（同一 chunk），只留后面的正文。 */
function withoutStartupNote(host: AcpHost, sessionId: string, text: string): string | null {
  const note = host.startupNotes?.get(sessionId);
  if (!note) return text;
  if (text === note) {
    host.startupNotes?.delete(sessionId);
    return null;
  }
  if (text.startsWith(note)) {
    host.startupNotes?.delete(sessionId);
    const rest = text.slice(note.length).replace(/^\s+/, "");
    // 摘要后面只剩空白：这仍然是一条纯噪声 chunk，不能当正文推给用户。
    return rest.trim() ? rest : null;
  }
  return text;
}

export function newTurnState(): AcpTurnState {
  return {
    assembling: new Map(),
    currentOnProgress: null,
    answerStarted: false,
    thoughtStarted: false,
    seenUpdateTypes: new Set(),
    seenTools: new Set(),
    endedTools: new Set(),
    inflightTools: new Map(),
    startedAt: 0,
    firstFrameAt: 0,
    sessionId: null,
    lastUsage: null,
  };
}

/** 进程重建：丢掉当前回合的拼接缓冲与进度回调（不碰磁盘 session 映射）。 */
export function clearAcpTurn(turn: AcpTurnState, host?: AcpHost): void {
  // 启动摘要按 sessionId 记在 host 上；进程重建后旧的 session 不会再收到 chunk，留着只是泄漏。
  host?.startupNotes?.clear();
  turn.assembling.clear();
  turn.inflightTools.clear();
  turn.currentOnProgress = null;
  turn.startedAt = 0;
  turn.firstFrameAt = 0;
  turn.sessionId = null;
  turn.lastUsage = null;
}

export function beginAcpTurn(
  turn: AcpTurnState,
  sessionId: string,
  onProgress?: (ev: AcpProgressEvent) => void,
): void {
  turn.assembling.set(sessionId, []);
  turn.currentOnProgress = onProgress ?? null;
  turn.answerStarted = false;
  turn.thoughtStarted = false;
  turn.seenUpdateTypes.clear();
  turn.seenTools.clear();
  turn.endedTools.clear();
  turn.inflightTools.clear();
  turn.startedAt = Date.now();
  turn.firstFrameAt = 0;
  turn.sessionId = sessionId;
  turn.lastUsage = null;
}

/**
 * 读 `usage_update` 里的上下文用量（ACP v1 `UsageUpdate`：`used` 已用 token、`size` 上限）。
 * 字段缺失/非有限数/上限为 0 一律返回 null：宁可显示「尚未统计」，也不显示 0 这种假数据。
 * `cost` 不采集（有的 agent 给、有的不给，口径也不统一），字段留着以后再说。
 */
export function acpUsageOf(u: unknown): AcpUsage | null {
  const rec = u as { used?: unknown; size?: unknown } | null | undefined;
  return usageOf(rec?.used, rec?.size);
}

/** 首帧耗时（毫秒）；还没收到任何帧时返回 -1。 */
export function acpTurnFirstFrameMs(turn: AcpTurnState): number {
  return turn.firstFrameAt ? turn.firstFrameAt - turn.startedAt : -1;
}

export function acpTurnText(turn: AcpTurnState, sessionId: string): string {
  return (turn.assembling.get(sessionId) ?? []).join("").trim();
}

export function acpTurnChunks(turn: AcpTurnState, sessionId: string): number {
  return (turn.assembling.get(sessionId) ?? []).length;
}

/**
 * 「空回合」：既没有文本输出，也没有工具调用（只有 session_info_update / usage_update 之类的状态帧）。
 * 有的 ACP 适配器会把 agent 拒绝 prompt 的失败映射成 stopReason=end_turn（pi-acp 0.0.35 就是这样），
 * 调用方若不检查，就会把这种回合当成成功，最后给用户发一条「（没有内容）」。
 */
export function acpTurnEmpty(turn: AcpTurnState, sessionId: string): boolean {
  if (acpTurnText(turn, sessionId)) return false;
  for (const t of turn.seenUpdateTypes) {
    if (t === "tool_call" || t === "tool_call_update") return false;
  }
  return true;
}

/** session/prompt 结果里的 stopReason（没有就返回 undefined）。 */
export function acpStopReason(result: unknown): string | undefined {
  const r = result as { stopReason?: unknown } | null | undefined;
  return typeof r?.stopReason === "string" ? r.stopReason : undefined;
}

export function endAcpTurn(turn: AcpTurnState, sessionId: string): void {
  turn.currentOnProgress = null;
  turn.assembling.delete(sessionId);
}

/** 喂一段 stdout：按行解析 JSON，非 JSON 日志行跳过；解析出的帧交给 `onFrame`。 */
export function feedAcpStdout(
  decoder: LineDecoder,
  chunk: Buffer,
  onFrame: (f: Record<string, any>) => void,
): void {
  for (const line of decoder.push(chunk)) {
    let f: Record<string, any>;
    try {
      f = JSON.parse(line);
    } catch {
      continue; // 有的 agent 会往 stdout 混日志行（DSH 实测），非 JSON 直接跳过
    }
    onFrame(f);
  }
}

/**
 * agent 回的 JSON-RPC error 帧（如 `-32602` 旧 model id 失效）。这是「agent 明确拒绝了这次请求」的唯一信号，
 * 必须与连接级故障（超时 / `acp process reset` / 无进程 / 写帧失败）区分：后者没有 `code`、也从不经 error 帧返回，
 * 只能由上层 kill 重建。
 *
 * 判据是**类型与 `code` 字段**，不要回去解析 `message` 文本——对端错误形状一变就会把「agent 明确拒绝」误判成连接级故障。
 */
export class AcpMethodError extends Error {
  /** JSON-RPC `error.code`；对端没给数字 code 时为 undefined。 */
  readonly code?: number;
  constructor(error: { code?: unknown; message?: unknown } | undefined) {
    const code = typeof error?.code === "number" ? error.code : undefined;
    const text =
      typeof error?.message === "string" && error.message
        ? code === undefined
          ? error.message
          : `${code}: ${error.message}`
        : JSON.stringify(error);
    super(text ?? "acp error");
    this.name = "AcpMethodError";
    if (code !== undefined) this.code = code;
  }
}

/**
 * 处理一帧：响应 → 兑现 pending；反向请求 → 走共用应答器；`session/update` → 进度与文本拼接。
 * 调用方负责把本函数挂到 stdout 解析后的每一帧上。
 */
export function handleAcpFrame(f: Record<string, any>, host: AcpHost): void {
  host.state.lastFrameAt = Date.now();
  host.state.frameSeq += 1;
  if (typeof f.id === "number" && (f.result !== undefined || f.error !== undefined)) {
    const p = host.pending.get(f.id);
    if (!p) return;
    p.clear();
    host.pending.delete(f.id);
    // committed-only agent 只回 session/prompt 的结果、从不发 session/update：也记首帧，
    // 否则 acpTurnFirstFrameMs() 恒为 -1，慢回合诊断会漏报。
    if (p.method === "session/prompt" && host.turn.sessionId && !host.turn.firstFrameAt)
      host.turn.firstFrameAt = Date.now();
    if (f.error) {
      host.log(`← ${p.method}#${f.id} ERROR ${JSON.stringify(f.error).slice(0, 200)}`, "warn");
      p.reject(new AcpMethodError(f.error));
    } else p.resolve(f.result);
    return;
  }
  // agent -> client 的反向请求（带 method + id）；必须应答，否则会挂到超时
  if (f.method && f.id !== undefined) {
    handleReverseRequest(
      f,
      (payload) => host.write(payload as Record<string, unknown>),
      (message) => host.log(message),
    );
    return;
  }
  const turn = host.turn;
  // 只记本回合自己的会话；并发 worker/控制桥的帧不能算进首帧。
  if (turn.sessionId && f.params?.sessionId === turn.sessionId && !turn.firstFrameAt) {
    turn.firstFrameAt = Date.now();
  }
  if (f.method === "session/update") {
    const u = f.params?.update;
    if (u?.sessionUpdate) turn.seenUpdateTypes.add(String(u.sessionUpdate)); // 诊断
    // 任意 session/update 帧都视为“活动” → 让 daemon 静默刷新心跳基线（流式期间不误报“仍在处理”）
    if (turn.currentOnProgress) {
      try {
        turn.currentOnProgress({ type: "activity" });
      } catch {
        /* ignore */
      }
    }
    if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      const text = withoutStartupNote(
        host,
        String(f.params.sessionId ?? ""),
        String(u.content.text ?? ""),
      );
      if (text !== null) {
        const arr = turn.assembling.get(f.params.sessionId);
        if (arr) arr.push(text);
        if (!turn.answerStarted && turn.currentOnProgress) {
          turn.answerStarted = true;
        }
        // 每个片段都带原文发一次：记录器把连续片段合并成一条事件，UI 才能还原完整正文。
        if (turn.currentOnProgress) {
          try {
            turn.currentOnProgress({ type: "answer", text });
          } catch {
            /* ignore */
          }
        }
      }
    } else if (u?.sessionUpdate === "agent_thought_chunk") {
      if (!turn.thoughtStarted) turn.thoughtStarted = true;
      if (turn.currentOnProgress) {
        try {
          turn.currentOnProgress({
            type: "thinking",
            text: String(u.content?.text ?? ""),
          });
        } catch {
          /* ignore */
        }
      }
    } else if (u?.sessionUpdate === "tool_call" || u?.sessionUpdate === "tool_call_update") {
      // 在途工具必须无条件记账：没有 onProgress 的回合（部分 worker 派发）同样要按工具声明的时长放宽空闲预算。
      const tid = String(u.toolCallId ?? u.title ?? ""); // 每个工具调用只上报一次 start
      const status = typeof u.status === "string" ? u.status : undefined;
      const purpose =
        typeof u.rawInput?.__tool_use_purpose === "string"
          ? clipDetail(u.rawInput.__tool_use_purpose)
          : undefined;
      const emit = (ev: AcpProgressEvent) => {
        try {
          turn.currentOnProgress?.(ev);
        } catch {
          /* ignore */
        }
      };
      if (tid && !turn.seenTools.has(tid)) {
        turn.seenTools.add(tid);
        turn.inflightTools.set(tid, {
          startedAt: Date.now(),
          declaredMs: declaredToolTimeoutMs(u.rawInput),
        });
        emit({
          type: "tool",
          phase: "start",
          toolCallId: tid,
          kind: u.kind,
          purpose,
          title: u.title,
          detail: toolDetail(u.rawInput),
        });
        // 少数 agent 第一帧就带终态：补一个 end，保证结果 item 不丢。
        if (status && ["completed", "failed", "blocked"].includes(status)) {
          turn.endedTools.add(tid);
          turn.inflightTools.delete(tid);
          emit({
            type: "tool",
            phase: "end",
            toolCallId: tid,
            status,
            title: u.title,
          });
        }
      } else if (
        tid &&
        status &&
        ["completed", "failed", "blocked"].includes(status) &&
        !turn.endedTools.has(tid)
      ) {
        turn.endedTools.add(tid);
        turn.inflightTools.delete(tid);
        emit({
          type: "tool",
          phase: "end",
          toolCallId: tid,
          status,
          title: u.title,
        });
      }
    } else if (u?.sessionUpdate === "usage_update") {
      // 用量是**会话级**事实，不是回合级：`session/new` 之后、恢复会话回放时都会推，那时回合对象还没开始。
      const usage = acpUsageOf(u);
      const sid = String(f.params?.sessionId ?? "");
      if (!usage) {
        host.log(`usage_update 字段不可用：${JSON.stringify(u).slice(0, 200)}`, "warn");
      } else {
        if (turn.sessionId === sid) turn.lastUsage = usage; // 回合外（warmup/建会话）只记会话级，不写回合
        if (sid) {
          try {
            host.onUsage?.(sid, usage);
          } catch {
            /* 记用量失败不能影响回合 */
          }
        }
      }
    }
  }
}

/**
 * 发一帧并处理写失败：按 id 清掉对应 pending、清定时器、reject。
 * brain / worker 共用，避免"写失败只打日志、请求挂到超时"的两套写法。
 * 没有数字 id 的帧（反向请求的应答）没人等，交给 `onUnhandledError` 记日志。
 */
export function writeRequestFrame(
  proc: Pick<AcpProcess, "write">,
  payload: Record<string, unknown>,
  pending: Map<number, AcpPending>,
  onUnhandledError?: (error: Error) => void,
): boolean {
  return proc.write(payload, (error) => {
    const id = payload.id;
    if (typeof id !== "number") {
      onUnhandledError?.(error);
      return;
    }
    const p = pending.get(id);
    if (!p) return;
    p.clear();
    pending.delete(id);
    p.reject(new Error(`写入 ACP 帧失败：${error.message}`));
  });
}

/** 连接断开时一次性 reject 所有在途请求：brain / worker / brain-check 共用。 */
export function failPending(pending: Map<number, AcpPending>, message: string): void {
  for (const p of pending.values()) {
    p.clear();
    p.reject(new Error(message));
  }
  pending.clear();
}

/**
 * 组装一条连接的最小请求/响应上下文：pending、回合状态、收帧计数与统一写帧。
 * 只覆盖协议层；进程生命周期、会话持久化和进程池仍由各调用方自己管。
 */
export function createAcpHost(init: {
  write: (payload: Record<string, unknown>, onError?: (error: Error) => void) => boolean;
  hasProcess: () => boolean;
  noProcessMessage: string;
  log: (message: string, level?: "info" | "warn" | "error") => void;
  onUnhandledWriteError?: (error: Error) => void;
  onUsage?: (sessionId: string, usage: AcpUsage) => void;
}): { host: AcpHost; turn: AcpTurnState; pending: Map<number, AcpPending> } {
  const pending = new Map<number, AcpPending>();
  const turn = newTurnState();
  const state: AcpTransportState = { lastFrameAt: 0, frameSeq: 0 };
  let idCounter = 0;
  const host: AcpHost = {
    pending,
    turn,
    state,
    hasProcess: init.hasProcess,
    noProcessMessage: init.noProcessMessage,
    nextId: () => ++idCounter,
    write: (payload) => {
      writeRequestFrame({ write: init.write }, payload, pending, init.onUnhandledWriteError);
    },
    log: init.log,
    ...(init.onUsage ? { onUsage: init.onUsage } : {}),
  };
  return { host, turn, pending };
}

/** 普通请求（initialize / session/new / load / resume / set_*）。 */
export function requestAcp(
  host: AcpHost,
  method: string,
  params: unknown,
  timeoutMs: number,
  timeoutText?: (method: string, timeoutMs: number) => string,
  soft?: { timeoutMs: number; onSlow: () => void },
): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!host.hasProcess()) {
      reject(new Error(host.noProcessMessage));
      return;
    }
    const id = host.nextId();
    host.log(`→ ${method}#${id}`);
    let softTimer: NodeJS.Timeout | undefined;
    const clearTimers = () => {
      clearTimeout(t);
      if (softTimer) clearTimeout(softTimer);
    };
    const t = setTimeout(() => {
      clearTimers();
      host.pending.delete(id);
      reject(
        new Error(
          timeoutText ? timeoutText(method, timeoutMs) : `${method} timeout after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);
    if (soft && soft.timeoutMs > 0 && soft.timeoutMs < timeoutMs) {
      softTimer = setTimeout(() => {
        try {
          soft.onSlow();
        } catch {
          /* 软超时回调不能影响请求本身 */
        }
      }, soft.timeoutMs);
    }
    host.pending.set(id, {
      resolve,
      reject,
      clear: clearTimers,
      method,
    });
    host.write({ jsonrpc: "2.0", id, method, params });
  });
}

export type PromptTimeouts = {
  idleMs: number;
  /** 空闲预算天花板：在途工具自己声明的时长最多把 idle 放宽到这里，真死不会被无限放行。
   *  **不**再用来杀进程——单轮跑多久都不杀（2026-12-08），超长由上层（任务推送 / 对话进度）报警。 */
  idleCeilingMs: number;
  firstFrameMs: number;
  /** 在途工具**没声明**时长时的空闲预算（读文件、抓网页这类）。默认沿用 idleMs。 */
  toolIdleMs?: number;
  /** 超预算先警告、再给这么多宽限才判死。默认 0（只警告，立刻取消）。 */
  graceMs?: number;
  /** 发 `session/prompt` 后等多久还没结束才掐进程（**只用于超时**；用户停止不等回包，见 `signal`）。默认 5000ms。 */
  cancelMs?: number;
  /** 用户主动中断：abort 后立刻发 `session/cancel`，回来的回合按 `TurnStoppedError` 抛（不重建、不重试、**不等**）。 */
  signal?: AbortSignal;
};

/** 在途工具的展示标签：`<id> 已跑/声明`，日志里一眼看出是哪个工具在拖。 */
function inflightLabels(turn: AcpTurnState): string[] {
  const now = Date.now();
  return [...turn.inflightTools.entries()].map(([id, t]) => {
    const ran = Math.round((now - t.startedAt) / 1000);
    const cap = t.declaredMs === undefined ? "?" : Math.round(t.declaredMs / 1000);
    return `${id.slice(0, 16)} ${ran}s/${cap}s`;
  });
}

/**
 * 本回合的空闲预算：有在途工具就按它**自己声明的时长**放宽（B 方案），
 * 没声明用 `toolIdleMs`（B′ 兜底），最后仍被 `idleCeilingMs` 夹住——真死不会被无限放行。
 */
export function idleBudgetMs(turn: AcpTurnState, timeouts: PromptTimeouts): number {
  const items = [...turn.inflightTools.values()];
  if (items.length === 0) return timeouts.idleMs;
  const declared = items.map((t) => t.declaredMs).filter((v): v is number => typeof v === "number");
  const base =
    declared.length > 0
      ? Math.max(timeouts.idleMs, Math.max(...declared) + INFLIGHT_MARGIN_MS)
      : (timeouts.toolIdleMs ?? timeouts.idleMs);
  return Math.min(base, timeouts.idleCeilingMs);
}

/**
 * `session/prompt` 专用：空闲超时（预算内无任何帧才判卡死）+ 首帧超时。
 * **没有总时长闸**：单轮跑多久都不杀——只看「是不是一直有帧」。跑得久由报警负责（见任务推送 / 对话进度提示）。
 * 空闲预算不是常量：在途工具声明了 `timeout` 就按它放宽（工具自己说多久，比「多久没声音」准）。
 * 判死分三步：超预算先 warn → 宽限期过了发 `session/cancel`（先礼）→ 再等 `cancelMs` 没结果才掐进程。
 * `session/cancel` 是 ACP 通知，走 SDK 适配器的 agent 都支持（pi-acp / opencode 实测 11–28ms 返回 cancelled）；
 * 不支持的 agent 会当未知通知忽略，那就只能等到 `cancelMs` 后硬杀。
 * **用户主动停止不走这条计时链**（2026-12-11 改）：abort 就立刻发 cancel 并判停本回，不等回包、不重置进程。
 */
export function promptAcp(host: AcpHost, params: unknown, timeouts: PromptTimeouts): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!host.hasProcess()) {
      reject(new Error(host.noProcessMessage));
      return;
    }
    const id = host.nextId();
    const startedAt = Date.now();
    host.state.lastFrameAt = Date.now(); // 重置空闲基线：从本次 prompt 发出算起，避免用上一回合的旧时间戳误判
    const startSeq = host.state.frameSeq; // 记录起点，用于判定本回合是否出过帧
    const graceMs = timeouts.graceMs ?? 0;
    const cancelMs = timeouts.cancelMs ?? 5000;
    const sessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
    const signal = timeouts.signal;
    let onAbort: (() => void) | null = null;
    let warnedAt = 0;
    let cancelSentAt = 0;
    /** 超时路径发过 cancel 后记下判定的类型：回包要沿用它，别一律当 idle（cap 不能重试）。 */
    let lastTimeoutWhy: "no-first-frame" | "idle" | null = null;
    /** 用户中断标记：只决定「回包算不算正常结束」，不参与计时——停止不等回包、也不拿连接去赌。 */
    let userStopped = false;
    let cancelTimer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    host.log(
      `→ session/prompt#${id} (idle=${timeouts.idleMs}ms toolIdle=${timeouts.toolIdleMs ?? timeouts.idleMs}ms ceiling=${timeouts.idleCeilingMs}ms firstFrame=${timeouts.firstFrameMs}ms grace=${graceMs}ms cancel=${cancelMs}ms)`,
    );
    /** 只看「超没超预算」，不管宽限：宽限是第二步的事，混在一起会让警告永远发不出来。 */
    const overBudgetWhy = (): "no-first-frame" | "idle" | null => {
      const idle = Date.now() - host.state.lastFrameAt;
      const total = Date.now() - startedAt;
      if (host.state.frameSeq === startSeq && total > timeouts.firstFrameMs)
        return "no-first-frame";
      // 只判「有没有帧」，不判总时长：跑满 3 小时的正常任务不该被杀（2026-12-08 实测 #52：
      // 30 分钟吐 215 段、被杀那一刻 lastFrameAgo=0ms，一直在干活）。跑久了由上层报警，不在这里动手。
      const overIdle = idle > idleBudgetMs(host.turn, timeouts);
      if (overIdle) return "idle";
      return null;
    };
    /** 只收字段没有第二个参数：用户中断也走这里，但**不重置进程**（停止=只叫停，不等于连接坏了）。 */
    const fail = (why: string) => {
      if (settled) return;
      settled = true;
      host.pending.delete(id);
      clearInterval(iv);
      if (cancelTimer) clearTimeout(cancelTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      const idle = Date.now() - host.state.lastFrameAt;
      const total = Date.now() - startedAt;
      const budgetMs = idleBudgetMs(host.turn, timeouts);
      const inflight = inflightLabels(host.turn);
      const detail = `(idle=${idle}ms total=${total}ms budget=${budgetMs}ms inflight=[${inflight.join(", ")}] cancelled=${cancelSentAt > 0})`;
      reject(
        why === "user"
          ? new TurnStoppedError(
              typeof sessionId === "string" ? acpTurnText(host.turn, sessionId) : "",
              detail,
            )
          : new Error(`session/prompt ${why} timeout ${detail}`),
      );
    };
    const iv = setInterval(() => {
      const idle = Date.now() - host.state.lastFrameAt;
      const why = overBudgetWhy();
      if (!why) {
        warnedAt = 0;
        cancelSentAt = 0;
        return;
      }
      // 第一步：超预算先警告，不杀（宽限期出帧就把警告撤掉）。
      if (graceMs > 0) {
        if (warnedAt === 0) {
          warnedAt = Date.now();
          const budgetMs = idleBudgetMs(host.turn, timeouts);
          const inflight = inflightLabels(host.turn);
          host.log(
            `session/prompt#${id} 已 ${Math.round(idle / 1000)}s 无帧，超出预算 ${Math.round(budgetMs / 1000)}s` +
              `（在途 ${inflight.join(", ") || "无"}），再等 ${Math.round(graceMs / 1000)}s 就取消`,
            "warn",
          );
          return;
        }
        if (Date.now() - warnedAt <= graceMs) return;
      }
      // 第二步：发 session/cancel，给 agent 一点时间把 stopReason 回来（回帧后这里会自然退出）。
      if (cancelSentAt === 0) {
        cancelSentAt = Date.now();
        lastTimeoutWhy = why;
        host.log(
          `session/prompt#${id} ${why} 超时，发 session/cancel（等 ${cancelMs}ms 再掐进程）`,
          "warn",
        );
        if (sessionId !== undefined) {
          host.write({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId },
          });
        }
        // 第三步：取消也唤不回来，判死。用独立的定时器等，不跟 5s 轮询对齐。
        cancelTimer = setTimeout(() => fail(lastTimeoutWhy ?? why), cancelMs);
      }
    }, 5000);
    // 用户主动中断：立刻发 session/cancel，然后把这一回合就地判停（不重建进程、不重试、不等回包）。
    // 停止要马上给反馈：pi-acp 实测 21–26 秒才回 cancelled，等它等不出来，反而会让人以为没停成。
    // 后台任务也用同一套（`tasks/task-manager.ts` 的 cancelTurn → abort），不再另发 cancel、也不自己掐点。
    if (signal) {
      onAbort = () => {
        if (settled) return;
        userStopped = true;
        host.log(`session/prompt#${id} 用户中断，发 session/cancel（不等回包）`, "warn");
        cancelSentAt = Date.now();
        if (sessionId !== undefined) {
          host.write({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId },
          });
        }
        fail("user");
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    host.pending.set(id, {
      // **超时**路径：agent 被取消后回的是正常响应（stopReason=cancelled），当作「停滞」抛出，让上层重建并重试一次，
      // 而不是把半截回答当成功交差。用户主动中断例外：那一回合已经判停过了，agent 后到的响应直接忽略。
      resolve: (v: unknown) => {
        if (cancelSentAt === 0 || userStopped) {
          resolve(v);
          return;
        }
        const stop = (v as { stopReason?: unknown } | undefined)?.stopReason;
        if (stop === undefined || stop === "cancelled") {
          // 超时后的回包：用发 cancel 时记下的类型报，别一律当 idle（cap 不能重试）。
          fail(lastTimeoutWhy ?? "idle");
          return;
        }
        resolve(v);
      },
      reject,
      clear: () => {
        clearInterval(iv);
        if (cancelTimer) clearTimeout(cancelTimer);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      },
      method: "session/prompt",
    });
    host.write({ jsonrpc: "2.0", id, method: "session/prompt", params });
  });
}

/** prompt 超时（idle / no-first-frame）。2026-12-08 起没有 cap：单轮不再有总时长闸。 */
export function isPromptTimeout(e: unknown): boolean {
  return e instanceof Error && /^session\/prompt (idle|no-first-frame) timeout/.test(e.message);
}

/** 值得「重建 + 恢复会话 + 重试一次」的停滞：idle / 首帧没来。 */
export function isPromptStall(e: unknown): boolean {
  return e instanceof Error && /^session\/prompt (idle|no-first-frame) timeout/.test(e.message);
}

/**
 * 用户主动中断（不是超时）：回合按正常结束处理——不重建进程、不重试、不等 agent 回包，队列继续跑下一条。
 */
export class TurnStoppedError extends Error {
  constructor(
    /** 中断前已流出来的正文（可能为空）：交给上层决定发不发。 */
    readonly partial: string = "",
    /** 日志用的现场（idle/total/inflight），不进 message——它不是错误原因，只是排查线索。 */
    readonly detail: string = "",
  ) {
    super("session/prompt 用户中断（停止不算失败：不重建进程、不重试）");
    this.name = "TurnStoppedError";
  }
}

export function isUserStop(e: unknown): e is TurnStoppedError {
  return e instanceof TurnStoppedError;
}

/** agent 明确回过带数字 `code` 的 JSON-RPC error 帧（如 -32602 旧 model id 失效）才算「模型值被拒」。
 *  判据是 `AcpMethodError` + 数字 `code` 两个字段，不再解析 `message` 文本；超时 / 无进程 / 写帧失败这些连接级
 *  故障既不是这个类型、也没有数字 `code`，必须抛给上层 kill 重建。 */
export function isExplicitAcpError(e: unknown): boolean {
  return e instanceof AcpMethodError && typeof e.code === "number";
}

/** 按配置选模型路由（如 DSH 的 deepseek-account）；没有 model 或模型已随启动参数传入的 agent 跳过。 */
export async function applyAcpModel(
  host: AcpHost,
  ag: ResolvedAgent,
  sessionId: string,
  timeoutMs: number,
): Promise<void> {
  if (!ag.model || ag.modelArg) return;
  try {
    await requestAcp(
      host,
      "session/set_config_option",
      { sessionId, configId: "model", value: ag.model },
      timeoutMs,
    );
    host.log(`model set ${ag.model}`);
  } catch (e) {
    // 只有 agent 明确拒绝这个 model id 才吞：模型是「跟随用户配置」的可选项，旧 id 失效不该把整轮打成失败。
    // 超时 / `acp process reset` / 无进程 / 写帧失败属于连接级故障，必须抛给上层 kill 重建，
    // 否则会拖到 prompt 首帧/空闲超时才暴露。
    if (!isExplicitAcpError(e)) throw e;
    host.log(
      `model set failed (${String(e)}) → 继续用 agent 自己的默认模型；可用 wemind brain set <agent> --model 覆盖`,
      "warn",
    );
  }
}

/** 从 `session/new|load|resume` 的回包里取可用模式 id；agent 不报 `modes` 时返回 null（=不校验，照样尝试）。 */
export function availableAcpModes(res: any): string[] | null {
  const list = res?.modes?.availableModes;
  if (!Array.isArray(list)) return null;
  const ids = list.map((m: any) => String(m?.id ?? m)).filter(Boolean);
  return ids.length ? ids : null;
}

/** 会话建立/恢复后切到预设声明的模式（免审批：claude-code 的 bypassPermissions、codex 的 agent-full-access）。
 *  **失败只记日志、不抛**：模式不可用（如 claude-code 以 root 跑却没有 IS_SANDBOX）时进程仍可用，
 *  审批请求继续由应答器处理（默认自动放行，`WEMIND_ACP_AUTO_ALLOW=0` 关闭）；抛错反而会把整轮打成失败。 */
export async function applyAcpSessionMode(
  host: AcpHost,
  ag: ResolvedAgent,
  sessionId: string,
  modes: string[] | null = null,
  timeoutMs: number,
): Promise<void> {
  if (!ag.sessionMode) return;
  if (modes && !modes.includes(ag.sessionMode)) {
    host.log(
      `session mode ${ag.sessionMode} 不在 agent 报告的可用模式 [${modes.join(",")}] 里——跳过；审批请求仍由应答器处理`,
    );
    return;
  }
  try {
    await requestAcp(host, "session/set_mode", { sessionId, modeId: ag.sessionMode }, timeoutMs);
    host.log(`session mode set ${ag.sessionMode}`);
  } catch (e) {
    host.log(`session mode set failed (${String(e)})——继续；审批请求仍由应答器处理`, "warn");
  }
}

/** 恢复会话后，agent 可能还在异步回放历史（gemini 的 loadSession 里 streamHistory 不 await）：
 *  先等帧流安静下来再开始本轮提问，否则回放的历史会被拼进答复。 */
export async function drainAcpReplay(host: AcpHost, ag: ResolvedAgent): Promise<void> {
  if (!ag.replayOnLoad) return;
  const before = host.state.frameSeq;
  const r = await waitForFrameQuiet({ seq: () => host.state.frameSeq });
  const drained = host.state.frameSeq - before;
  if (drained > 0) host.log(`drained ${drained} replay frame(s)${r.timedOut ? " (cap)" : ""}`);
}
