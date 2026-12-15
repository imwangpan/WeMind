/**
 * 聊天记录的**记录器**：回合开始时建行、过程中攒事件、收尾时补齐输出与检索文本。
 *
 * 为什么写在这里（而不是 turn.ts 里直接写库）：微信对话和远程任务两条链路都要记，逻辑必须只有一份；
 * 调用方只负责「告诉我发生了什么」，遇到配置/库的问题由记录器自己吞掉。
 * 为什么失败必须吞：记录是旁路能力，记录库坏了绝不能让用户的对话失败或变慢。
 */

import { createLogger, DATA_DIR } from "@wemind/wechat-ilink-core";

import { loadRegistry } from "../sessions/registry-store.js";
import { readWechatSettings } from "../agents/config/wechat-settings.js";
import { normalizeRetention, type RetentionOptions } from "./retention.js";
import { redactSecrets, segmentText } from "./segment.js";
import { UNBOUND_PREFIX, type EventRow, type TurnStatus } from "./store.js";
import { HistoryWriter, type WriterHealth } from "./writer.js";

const log = createLogger("wechat-daemon");

/** 单轮事件上限：一个长任务能刷几千条工具事件，超过就没有浏览价值，只会把库撑大。 */
const MAX_EVENTS_PER_TURN = 300;
/** 单条事件文本上限（思考/回答片段）；再长也只在权威输出里保留。 */
const MAX_EVENT_TEXT = 4000;
/** 用户输入/成品回答的存储上限：粘贴几十万字的多半是日志，截断后仍能检索到关键词。 */
const MAX_TURN_TEXT = 64_000;
const CLIP_MARK = "\n…（已截断）";

let writer: HistoryWriter | undefined;
let exitHook = false;

/** 聊天记录的配置：每次开回合都重读文件，用户在设置里改完立刻生效，不需要重启。 */
export function historyOptions(): RetentionOptions {
  try {
    return normalizeRetention(readWechatSettings(DATA_DIR).settings.history);
  } catch {
    return normalizeRetention({});
  }
}

function ensureWriter(): HistoryWriter {
  if (!writer) {
    writer = new HistoryWriter({ dir: DATA_DIR });
    // 崩溃恢复：上次进程没走完的回合标 interrupted，避免列表里永远挂着「进行中」。
    const n = writer.sweep();
    if (n > 0) log.info(`[history] 上次有 ${n} 个回合未走完，已标记为中断`);
    if (!exitHook) {
      exitHook = true;
      // 退出前把缓冲刷干净：事件是攒批写的，不刷就丢最后两秒。
      process.once("exit", () => {
        try {
          writer?.close();
        } catch {
          /* 退出阶段不抛 */
        }
      });
    }
  }
  return writer;
}

export function getHistoryWriter(): HistoryWriter {
  return ensureWriter();
}

/** 测试用：替换或清空单例，避免用例之间共享同一个库文件。 */
export function resetHistoryForTest(w?: HistoryWriter): void {
  writer?.close();
  writer = w;
}

export function historyHealth(): WriterHealth {
  return ensureWriter().health();
}

/** 手动/定时清理入口；返回给人看的一句话（无动作时为空）。 */
export function pruneHistory(
  options: { force?: boolean } = {},
  input: RetentionOptions = historyOptions(),
): string | undefined {
  return ensureWriter().maybePrune(input, options);
}

export type TurnEvent =
  | {
      type: "tool";
      at: number;
      phase?: string;
      toolId?: string;
      status?: string;
      kind?: string;
      purpose?: string;
      title?: string;
      detail?: string;
    }
  | {
      type: "answer" | "thinking" | "activity" | "in" | "out" | "retry" | "error";
      at: number;
      text?: string;
    };

export type TurnInput = {
  userId: string;
  kind: "brain" | "task";
  agent: string;
  inputText: string;
  origin?: string;
  taskId?: number;
  model?: string;
  /** 拼给大脑的完整提示（含注入的上下文/风格/任务摘要），用于区分「用户说的」和「我们拼的」。 */
  promptText?: string;
  injected?: string;
  attachments?: unknown;
  quote?: unknown;
  /** 触发本回合的入站消息 ID（`WeixinMessage.message_id`）：引用反查用。 */
  messageId?: string;
  /** 任务回合的 messages 引用（`task.key`），会写进 session_ref。 */
  sessionRef?: string;
  startedAt?: number;
};

export type TurnFinalizePatch = {
  status: TurnStatus;
  /** ACP sessionId；不传则沿用 `unbound:<userId>` 兜底会话。 */
  sessionId?: string;
  sessionRef?: string;
  /** 收尾时补写「拼给大脑的提示」（附件下载提示等）：建行时还不知道注入了什么。 */
  injected?: string;
  agent?: string;
  model?: string;
  error?: string;
  sentText?: string;
  outMedia?: number;
  usage?: { used: number; size: number };
  attempts?: number;
  endedAt?: number;
};

function clip(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  if (s.length <= MAX_TURN_TEXT) return s;
  return s.slice(0, MAX_TURN_TEXT) + CLIP_MARK;
}

function clipEvent(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return s.length <= MAX_EVENT_TEXT ? s : `${s.slice(0, MAX_EVENT_TEXT)}…`;
}

/** 会话标签：优先用用户起的名字，其次用登记表里的标题摘要；都没有就空着，由展示层退成短编号。 */
function labelForSession(
  sessionId: string,
  userId: string,
): { label?: string; title?: string; agent?: string } {
  try {
    const entry = loadRegistry().entries.find(
      (e) => e.sessionId === sessionId && e.userId === userId,
    );
    if (!entry) return {};
    const out: { label?: string; title?: string; agent?: string } = {
      agent: entry.agent,
    };
    if (entry.name) out.label = entry.name;
    else if (entry.title) out.label = entry.title.slice(0, 24);
    if (entry.title) out.title = entry.title;
    return out;
  } catch {
    return {};
  }
}

/** 一轮聊天的写入句柄；`turnId` 为空表示这轮没有记录（记录关闭或库不可用）。 */
export class TurnRecorder {
  readonly turnId?: number;
  private seq = -1;
  private events = 0;
  private pendingText?: {
    type: "answer" | "thinking";
    at: number;
    text: string;
  };
  private finalized = false;
  private readonly input: TurnInput;
  private readonly startedAt: number;
  private readonly w: HistoryWriter | undefined;
  private readonly sessionIdAtBegin: string;

  constructor(w: HistoryWriter | undefined, input: TurnInput) {
    this.w = w;
    this.input = input;
    this.startedAt = input.startedAt ?? Date.now();
    if (!w) {
      // 记录关闭：句柄存在但完全不碰库，调用方无需分支。
      this.sessionIdAtBegin = "";
      return;
    }
    // 先挂在兜底会话上：回合开始的那一刻还不知道 ACP sessionId（session/new 在 prompt 之前才发生），
    // 收尾时再改挂到真实会话——这样「先写后跑」和「崩溃也有记录」两个要求能同时成立。
    const store = w.storeOrUndefined();
    this.sessionIdAtBegin = store
      ? store.ensureUnboundSession(input.userId, this.startedAt)
      : `${UNBOUND_PREFIX}${input.userId}`;
    this.turnId = w.beginTurn({
      sessionId: this.sessionIdAtBegin,
      userId: input.userId,
      kind: input.kind,
      origin: input.origin,
      agent: input.agent,
      model: input.model,
      sessionRef: input.sessionRef,
      taskId: input.taskId,
      status: "running",
      inputText: redactSecrets(clip(input.inputText) ?? ""),
      injected: input.injected ? redactSecrets(clip(input.injected) ?? "") : undefined,
      attachments: input.attachments,
      quote:
        input.quote === undefined
          ? undefined
          : redactSecrets(
              clip(typeof input.quote === "string" ? input.quote : JSON.stringify(input.quote)) ??
                "",
            ),
      messageId: input.messageId,
      startedAt: this.startedAt,
      promptChars: input.promptText?.length,
    });
    // 入站消息的引用行：id → 原文（纯文本也有；附件则记媒体占位）。按 user 隔离的查询在查询层做。
    if (input.messageId && this.turnId !== undefined) {
      const store = w.storeOrUndefined();
      if (store) {
        const turnId = this.turnId;
        try {
          store.upsertMessageRefs([
            {
              messageId: input.messageId,
              direction: "in",
              turnId,
              userId: input.userId,
              body: redactSecrets(clip(input.inputText) ?? ""),
              media:
                input.attachments === undefined ? undefined : JSON.stringify(input.attachments),
              createdAt: this.startedAt,
            },
          ]);
        } catch {
          /* 引用索引失败不影响回合 */
        }
      }
    }
  }

  /** 过程事件：工具调用/思考/回答片段。超出上限后静默丢弃（不是错误）。 */
  event(ev: TurnEvent): void {
    if (this.turnId === undefined || this.finalized || !this.w) return;
    if (ev.type === "answer" || ev.type === "thinking") {
      // 正文/思考是流式片段：连续同类型的合并成一条，否则一轮 300 个片段就把事件表刷满。
      const text = ev.text ?? "";
      if (!text) return;
      if (this.pendingText && this.pendingText.type === ev.type) {
        const merged = this.pendingText.text + text;
        if (merged.length <= MAX_EVENT_TEXT) {
          this.pendingText.text = merged;
          return;
        }
        // 超长不是“丢掉后续”：先把已攒的部分收成一条（带省略号表明续），再从这里接着攒。
        this.pendingText.text = `${merged.slice(0, MAX_EVENT_TEXT)}…`;
        this.flushText();
        this.pendingText = { type: ev.type, at: ev.at, text: "" };
        return;
      }
      this.flushText();
      this.pendingText = {
        type: ev.type,
        at: ev.at,
        text: text.slice(0, MAX_EVENT_TEXT),
      };
      return;
    }
    this.flushText();
    if (this.events >= MAX_EVENTS_PER_TURN) return;
    this.events += 1;
    this.seq += 1;
    const row: EventRow = { seq: this.seq, at: ev.at, type: ev.type };
    if (ev.type === "tool") {
      if (ev.toolId) row.toolId = ev.toolId;
      const bits = [ev.phase, ev.status, ev.kind, ev.purpose].filter(Boolean).join(" ");
      if (ev.title) row.text = redactSecrets(clipEvent(ev.title) ?? "");
      if (ev.detail)
        row.detail = redactSecrets(clipEvent(bits ? `${bits} · ${ev.detail}` : ev.detail) ?? "");
      else if (bits) row.detail = bits;
    } else if (ev.text) {
      row.text = redactSecrets(clipEvent(ev.text) ?? "");
    }
    this.w.pushEvents(this.turnId, [row]);
  }

  /** 把攒着的正文/思考片段写成一条事件（顺序必须与工具事件交叉得对）。 */
  private flushText(): void {
    const p = this.pendingText;
    if (!p || this.turnId === undefined || !this.w) return;
    this.pendingText = undefined;
    if (this.events >= MAX_EVENTS_PER_TURN) return;
    this.events += 1;
    this.seq += 1;
    this.w.pushEvents(this.turnId, [
      {
        seq: this.seq,
        at: p.at,
        type: p.type,
        text: redactSecrets(clipEvent(p.text) ?? ""),
      },
    ]);
  }

  /** 出站消息（我们的回复）登记引用行：服务端分配了 message_id 才有。 */
  recordOutbound(messageId: string, sentText: string): void {
    if (!messageId || this.turnId === undefined || !this.w) return;
    const store = this.w.storeOrUndefined();
    if (!store) return;
    try {
      store.upsertMessageRefs([
        {
          messageId,
          direction: "out",
          turnId: this.turnId,
          userId: this.input.userId,
          body: redactSecrets(clip(sentText) ?? ""),
          createdAt: Date.now(),
        },
      ]);
    } catch {
      /* 引用索引失败不影响回合 */
    }
  }

  /** 收尾：补输出、状态、用量，再把这一轮写进检索表。幂等——重复调用只取第一次。 */
  finalize(patch: TurnFinalizePatch): void {
    if (this.turnId === undefined || this.finalized || !this.w) return;
    this.finalized = true;
    this.flushText();
    const w = this.w;
    const endedAt = patch.endedAt ?? Date.now();
    const sentText = redactSecrets(clip(patch.sentText) ?? "");
    let sessionId = this.sessionIdAtBegin;
    if (patch.sessionId) {
      sessionId = patch.sessionId;
      const store = w.storeOrUndefined();
      if (store) {
        const meta = labelForSession(sessionId, this.input.userId);
        store.upsertSession({
          sessionId,
          label: meta.label,
          userId: this.input.userId,
          agent: patch.agent ?? this.input.agent,
          // 没有现成标题时用首条输入兜底（只取一行）；已有标题不会被覆盖。
          title:
            meta.title ??
            redactSecrets(clip(this.input.inputText) ?? "")
              .replace(/\s+/g, " ")
              .slice(0, 60),
          createdAt: endedAt,
          lastUsedAt: endedAt,
        });
      }
    }
    w.finalize(
      this.turnId,
      {
        sessionId,
        agent: patch.agent ?? this.input.agent,
        model: patch.model,
        sessionRef: patch.sessionRef ?? this.input.sessionRef,
        status: patch.status,
        injected: patch.injected ? redactSecrets(clip(patch.injected) ?? "") : undefined,
        error: patch.error ? redactSecrets(clipEvent(patch.error) ?? "") : undefined,
        sentText,
        outMedia: patch.outMedia,
        usageUsed: patch.usage?.used,
        usageSize: patch.usage?.size,
        endedAt,
        durationMs: endedAt - this.startedAt,
        answerChars: sentText.length,
        attempts: patch.attempts,
      },
      // 检索文本 = 输入 + 注入 + 输出，按字切分后交给 FTS5；写入前同样脱敏，
      // 否则搜密钥能搜到原文，等于脱敏只修了展示层。
      segmentText(
        `${redactSecrets(clip(this.input.inputText) ?? "")}\n${redactSecrets(clip(this.input.injected ?? "") ?? "")}\n${sentText}`,
      ),
    );
    // 清理放在回合边界：用户刚说完话，删旧数据不会影响他正在等什么。
    try {
      w.maybePrune(historyOptions());
    } catch {
      /* 清理失败不影响本轮 */
    }
  }
}

/** 开一轮记录；记录关闭时返回的句柄 `turnId` 为空，各方法都是 no-op（调用方不必分支）。 */
export function beginTurn(input: TurnInput): TurnRecorder {
  const opts = historyOptions();
  if (!opts.enabled) return new TurnRecorder(undefined, input);
  try {
    return new TurnRecorder(ensureWriter(), input);
  } catch (e) {
    log.warn(`[history] 本轮无法记录：${(e as Error).message}`);
    return new TurnRecorder(undefined, input);
  }
}
