/**
 * worker 任务回合适配器：把 `WorkerConn.ask` 接到通用回合内核。
 *
 * 只负责 worker 特有的 prompt 拼装、进度事件映射、停止/错误文案；
 * 历史、统一出站、超时与重试策略由内核和 DeliveryService 处理。
 */
import { isUserStop } from "../acp/protocol/acp-connection.js";
import type { PromptImage } from "../acp/prompt-media.js";
import type {
  TurnAdapter,
  TurnAdapterResult,
  TurnOutcomeDraft,
  TurnPolicy,
  TurnProgressEvent,
  TurnPrompt,
  TurnSpec,
} from "../daemon/turn/contracts.js";
import { buildInboundSections } from "../daemon/turn/inbound.js";
import type { WorkerConn, WorkerProgressEvent } from "./worker-acp.js";

export type TaskErrorKind = "resume-fail" | "provider" | "other";

export type TaskTurnAdapterOptions = {
  taskId: number;
  sessionKey: string;
  agent: string;
  conn: WorkerConn;
  wasResume: boolean;
  images?: PromptImage[];
  progress: boolean;
  /** 推送开关只决定发不发，事件始终要进历史。 */
  classifyError: (e: unknown, wasResume: boolean) => TaskErrorKind;
  formatSuccess: (raw: string, stoppedByUser: boolean, hasOutput: boolean) => string;
  formatStopped: (raw: string) => string;
  formatError: (kind: TaskErrorKind, error: unknown) => string;
  isStoppedByUser: () => boolean;
};

export class TaskTurnAdapter implements TurnAdapter {
  readonly replyMode = "reply-media" as const;
  lastErrorKind: TaskErrorKind = "other";
  lastErrorMessage = "";
  lastPartial = "";
  lastRawText = "";
  lastStoppedByUser = false;
  private context: import("../daemon/turn/contracts.js").TurnAdapterContext | undefined;

  constructor(private readonly o: TaskTurnAdapterOptions) {}

  buildPrompt(input: Parameters<TurnAdapter["buildPrompt"]>[0]): TurnPrompt {
    this.context = input.context;
    const sections = buildInboundSections(input.inbound);
    const promptText = [...sections.injected, sections.userText].filter(Boolean).join("\n");
    return {
      promptText,
      injected: sections.injected.length ? sections.injected.join("\n") : undefined,
      images: this.o.images,
    };
  }

  async ask(input: Parameters<TurnAdapter["ask"]>[0]): Promise<TurnAdapterResult> {
    let restoreNoticeSent = false;
    const onRestoreSlow = () => {
      if (restoreNoticeSent) return;
      restoreNoticeSent = true;
      this.context?.progress?.text("⏳ 正在接回电脑端会话，首次加载可能较慢，请稍候…");
    };
    try {
      const out = await this.o.conn.ask(
        input.prompt.promptText,
        this.o.sessionKey,
        (ev: WorkerProgressEvent) => {
          this.forwardEvent(ev, input.onEvent);
          if (this.o.progress && ev.type === "tool" && ev.phase !== "end") {
            this.context?.progress?.text(`🔧 任务 #${this.o.taskId} 正在调用工具…`);
          }
        },
        { strictResume: this.o.wasResume, images: this.o.images, onRestoreSlow },
      );
      const usage = this.o.conn.usageOf(this.o.sessionKey);
      this.lastRawText = out ?? "";
      this.lastStoppedByUser = this.o.isStoppedByUser();
      return {
        text: out ?? "",
        usage: usage ? { used: usage.used, size: usage.size } : undefined,
        sessionId: this.o.conn.sessionIdOf(this.o.sessionKey),
        agent: this.o.agent,
        meta: { stoppedByUser: this.o.isStoppedByUser() },
      };
    } catch (e) {
      if (isUserStop(e)) {
        const partial = typeof e.partial === "string" ? e.partial : "";
        this.lastPartial = partial;
        return {
          text: "",
          status: "stopped",
          sessionId: this.o.conn.sessionIdOf(this.o.sessionKey),
          agent: this.o.agent,
          meta: { stopped: true, partial },
        };
      }
      this.lastErrorKind = this.o.classifyError(e, this.o.wasResume);
      this.lastErrorMessage = String(e instanceof Error ? e.message : e);
      throw e;
    }
  }

  async stop(): Promise<void> {
    this.o.conn.cancelTurn(this.o.sessionKey);
  }

  formatOutcome(result: TurnAdapterResult, _spec: TurnSpec): TurnOutcomeDraft {
    const meta = (result.meta ?? {}) as {
      stopped?: boolean;
      partial?: string;
      stoppedByUser?: boolean;
    };
    if (meta.stopped || result.status === "stopped") {
      return { text: this.o.formatStopped(meta.partial ?? result.text ?? "") };
    }
    const raw = result.text ?? "";
    return { text: this.o.formatSuccess(raw, Boolean(meta.stoppedByUser), Boolean(raw)) };
  }

  private forwardEvent(ev: WorkerProgressEvent, onEvent: (ev: TurnProgressEvent) => void): void {
    if (ev.type === "tool") {
      onEvent({
        type: "tool",
        at: Date.now(),
        phase: ev.phase,
        toolId: ev.toolCallId,
        status: ev.status,
        kind: ev.kind,
        purpose: ev.purpose,
        title: ev.title,
        detail: ev.detail,
      });
    } else if (ev.type === "answer" || ev.type === "thinking") {
      onEvent({ type: ev.type, at: Date.now(), text: ev.text });
    }
  }
}

/** worker 的回合策略：重试由任务状态机显式处理，内核不做自动重试/心跳（typing/报警由 runtime 负责）。 */
export function taskTurnPolicy(
  formatError: (kind: TaskErrorKind, error: unknown) => string,
  getKind: () => TaskErrorKind,
): TurnPolicy {
  return {
    progress: {},
    retry: {
      maxAttempts: 1,
      shouldRetry: () => false,
    },
    formatError: (e) => formatError(getKind(), e),
  };
}
