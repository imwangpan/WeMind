import { createLogger, MessageItemType } from "@wemind/wechat-ilink-core";
import { askBrainTurn, BRAIN_ALARM_MS, heartbeatMs, supportsImages } from "../../acp/brain-acp.js";

import {
  isUserStop,
  type AcpProgressEvent as BrainTurnEvent,
} from "../../acp/protocol/acp-connection.js";
import { getAgent } from "../../agents/agent-slot.js";
import { readWechatSettings, replyStyleHint } from "../../agents/config/wechat-settings.js";
import { setTyping } from "./turn-reply.js";
import { DATA_DIR } from "@wemind/wechat-ilink-core";
import { planImageTurn } from "../messaging/image-reply.js";
import { prepareInboundMedia } from "../messaging/inbound-media.js";
import { handoffPrefix } from "../../sessions/handoff.js";
import { planProgressEmission, resolveHeartbeatMs, shouldSendToolEnd } from "./turn-policy.js";
import { runningTaskCount, taskDigest } from "../../tasks/task-manager.js";
import type { TaskDelegation } from "../task-delegation.js";
import type { DaemonContext } from "../daemon-context.js";
import { brainErrorMessage, brainFailurePlan, toolIcon, toolSummary } from "../daemon-routing.js";
import { formatQuoteRef, inboundText } from "./inbound.js";
import type {
  InboundMessage,
  TurnAdapter,
  TurnAdapterResult,
  TurnOutcomeDraft,
  TurnPolicy,
  TurnPrompt,
  TurnProgressEvent,
  TurnSpec,
} from "./contracts.js";

const log = createLogger("wechat-daemon");

export type BrainAdapterOptions = {
  ctx: DaemonContext;
  delegation?: TaskDelegation;
  /** 兼容旧调用：外部传入的首选 context_token（否则用最新缓存）。 */
  fallbackToken?: string;
};

type Prepared = Awaited<ReturnType<typeof prepareInboundMedia>>;

export class BrainTurnAdapter implements TurnAdapter {
  readonly replyMode = "reply-media" as const;
  private readonly ctx: DaemonContext;
  private readonly delegation?: TaskDelegation;
  private spec?: TurnSpec;
  private promptInjected?: string;
  private stopped = false;
  private rejectText?: string;
  private rejectLog?: string;
  private prepared?: Prepared;
  private plan?: ReturnType<typeof planImageTurn>;
  private startedAt = Date.now();
  private adapterContext?: import("./contracts.js").TurnAdapterContext;

  constructor(opts: BrainAdapterOptions) {
    this.ctx = opts.ctx;
    this.delegation = opts.delegation;
  }

  async buildPrompt(input: {
    spec: TurnSpec;
    inbound: InboundMessage[];
    attachments: { attachments: import("./contracts.js").InboundAttachment[] };
    context: import("./contracts.js").TurnAdapterContext;
  }): Promise<TurnPrompt> {
    this.spec = input.spec;
    this.adapterContext = input.context;
    this.startedAt = input.spec.startedAt ?? Date.now();
    const text = inboundText(input.inbound);
    const { ctx } = this;
    const { homeModeAtBoot: homeMode, inboundMediaPruner, turn: turnState } = ctx;
    const to = input.spec.to ?? input.spec.userId;
    const onHint = (t: string) => {
      void input.context.sendProgress?.(t).catch(() => {});
    };
    const prepared = {
      images: [] as Prepared["images"],
      notes: [] as string[],
      failures: [] as string[],
      imageCount: 0,
      otherCount: 0,
    };
    const withAttachments = input.inbound.filter((msg) => msg.attachments?.length);
    const mediaGroups = withAttachments.length
      ? withAttachments
      : [
          {
            messageId: input.inbound[0]?.messageId,
            attachments: [] as NonNullable<InboundMessage["attachments"]>,
          },
        ];
    for (const msg of mediaGroups) {
      const part = await prepareInboundMedia(msg.attachments ?? [], {
        messageId: msg.messageId ?? "",
        onHint,
        homeMode,
        inboundMediaPruner,
      });
      prepared.images.push(...part.images);
      prepared.notes.push(...part.notes);
      prepared.failures.push(...part.failures);
      prepared.imageCount += part.imageCount;
      prepared.otherCount += part.otherCount;
    }
    this.prepared = prepared;
    const inboundNotes = input.inbound.flatMap((m) => m.notes ?? []);
    const incomingNotes = [...inboundNotes, ...prepared.notes];
    const images = prepared.images;
    const hasTextOrOther = !!text.trim() || incomingNotes.length > 0;
    const plan = planImageTurn(
      prepared.imageCount,
      images.length,
      supportsImages(),
      hasTextOrOther,
    );
    this.plan = plan;
    const imageNote = plan.kind === "text-only" ? plan.note : "";
    if (imageNote)
      log.warn(`image ignored (${images.length}/${prepared.imageCount} usable): ${imageNote}`);
    if (plan.kind === "reject") {
      this.rejectText = plan.text;
      this.rejectLog = "image unusable and no text; rejected gracefully";
      this.promptInjected = incomingNotes.join("\n");
      return { promptText: "", injected: this.promptInjected, images: [] };
    }
    if (!hasTextOrOther && images.length === 0) {
      const reason = prepared.failures.length
        ? `📎 附件没能下载下来（${prepared.failures.join("、")}），请重新发一次。`
        : "这条消息里没有可处理的内容，请换一种形式再发一次。";
      this.rejectText = reason;
      this.rejectLog = "attachments unusable and no text; rejected gracefully";
      this.promptInjected = incomingNotes.join("\n");
      return { promptText: "", injected: this.promptInjected, images: [] };
    }

    const wxSettings = readWechatSettings(DATA_DIR);
    if (wxSettings.problem) {
      if (wxSettings.problem !== turnState.warnedSettingsProblem) {
        turnState.warnedSettingsProblem = wxSettings.problem;
        log.warn(`wechat-settings: ${wxSettings.problem}`);
      }
    } else {
      turnState.warnedSettingsProblem = "";
    }
    const injectedParts: string[] = [];
    for (const msg of input.inbound) {
      const quoteText = formatQuoteRef(msg.quote);
      if (quoteText) injectedParts.push(quoteText);
    }
    if (input.spec.handoff?.text) {
      injectedParts.push(handoffPrefix(input.spec.handoff.fromAgent, input.spec.handoff.text));
    }
    if (incomingNotes.length) injectedParts.push(...incomingNotes);
    const promptText = [text.trim(), replyStyleHint(wxSettings.settings.replyStyle), taskDigest(to)]
      .filter(Boolean)
      .join("\n\n");
    this.promptInjected = injectedParts.join("\n\n");
    const fullPrompt = [this.promptInjected, promptText].filter(Boolean).join("\n\n");
    const imagesForBrain = plan.kind === "text-only" ? [] : images;
    return {
      promptText: fullPrompt,
      injected: this.promptInjected,
      images: imagesForBrain,
      notes: incomingNotes,
    };
  }

  async ask(input: {
    prompt: TurnPrompt;
    onEvent: (ev: TurnProgressEvent) => void;
    signal: AbortSignal;
  }): Promise<TurnAdapterResult> {
    const spec = this.spec;
    const context = this.adapterContext;
    if (!spec || !context) throw new Error("BrainTurnAdapter.ask called before buildPrompt");
    this.stopped = false;
    if (this.rejectText) {
      return {
        text: this.rejectText,
        status: "failed",
        meta: { rejected: true, log: this.rejectLog },
      };
    }
    const { ctx, delegation } = this;
    const { account, sends, config, typingTickets, turn: turnState } = ctx;
    const to = spec.to ?? spec.userId;
    const ctxToken = spec.ctxToken;
    const runId = spec.runId;
    const promptText = input.prompt.promptText;
    const imgs = input.prompt.images ?? [];
    const prepared = this.prepared;
    const plan = this.plan;
    if (!prepared || !plan) throw new Error("BrainTurnAdapter missing prepared media");

    const cx = () => turnState.active?.token ?? ctxToken;
    const emitProgress = (
      send: () => Promise<unknown>,
      opts?: { ackOnly?: boolean; countBudget?: boolean; visible?: boolean },
    ): boolean => {
      if (progressDisabled) return false;
      const visible = opts?.visible !== false;
      const b = sends.budgetOf(to);
      const planP = planProgressEmission(b, config.consecLimit, opts, runningTaskCount(to));
      if (planP.kind === "skip") return false;
      const sendWithTyping = (run: () => Promise<unknown>) => {
        void run()
          .then(() => {
            consecutiveProgressFailures = 0;
            return setTyping(typingTickets, account, to, cx(), 1);
          })
          .catch((e) => {
            consecutiveProgressFailures += 1;
            if (consecutiveProgressFailures >= 3 && !progressDisabled) {
              progressDisabled = true;
              log.warn(
                `progress disabled for this turn after ${consecutiveProgressFailures} consecutive failures`,
              );
            }
            log.warn("progress send failed:", String(e));
          });
      };
      if (planP.kind === "pause") {
        b.awaiting = true;
        sendWithTyping(async () => {
          const r = await context.sendProgress?.(
            "⚠️ 接近微信连续消息上限，我先暂停进度提示、继续在后台处理；完成后会把结果直接发给你。想立刻恢复进度可回复「继续」（只对这一轮有效，回合结束后就不算了）。",
            { state: 1, runId },
          );
          if (r && !r.ok) throw new Error(r.error ?? "progress send failed");
        });
        return false;
      }
      // 预算只在 DeliveryService 真正发出时记一次，避免同一条进度被算两份。
      void visible;
      sendWithTyping(send);
      return true;
    };
    let consecutiveProgressFailures = 0;
    let progressDisabled = false;
    const sendProgress = (msg: string, opts?: { ackOnly?: boolean }): boolean =>
      emitProgress(async () => {
        const r = await context.sendProgress?.(msg, { state: 1, runId });
        if (r && !r.ok) throw new Error(r.error ?? "progress send failed");
      }, opts);

    const answerStartedRef = { value: false };
    const toolName = (ev: { title?: string; kind?: string }) =>
      ev.title?.trim() || ev.kind?.trim() || "tool";
    const toolStatus = (status?: string) =>
      status === "completed" || status === "failed" || status === "blocked" ? status : "unknown";
    let step = 0;
    let partialText = "";
    let lastToolStartAt = 0;
    const toolSteps = new Map<string, { step: number; startedAt: number }>();

    const attempt = async (): Promise<Awaited<ReturnType<typeof askBrainTurn>>> => {
      answerStartedRef.value = false;
      partialText = "";
      let alarmLevel = 0;
      const alarmFrom = Date.now();
      const alarmTimer = setInterval(() => {
        const ran = Date.now() - alarmFrom;
        const alarmMs = Number(process.env.WECHAT_BRAIN_CAP_MS) || BRAIN_ALARM_MS;
        const level = ran >= alarmMs * 2 ? 2 : ran >= alarmMs ? 1 : 0;
        if (level <= alarmLevel) return;
        alarmLevel = level;
        const mins = Math.round((alarmMs * level) / 60_000);
        const span =
          mins >= 60 ? `${(mins / 60).toFixed(mins % 60 === 0 ? 0 : 1)} 小时` : `${mins} 分钟`;
        sendProgress(`⏳ 这一轮已经跑了 ${span}，结果还没出来，还在跑（不是卡住）。`);
      }, 5000);
      try {
        return await askBrainTurn(
          to,
          promptText,
          (ev: BrainTurnEvent) => {
            const now = Date.now();
            if (ev.type === "tool") {
              input.onEvent({
                type: "tool",
                at: now,
                phase: ev.phase,
                toolId: ev.toolCallId,
                status: ev.status,
                kind: ev.kind,
                purpose: ev.purpose,
                title: ev.title,
                detail: ev.detail,
              });
              const isEnd = ev.phase === "end";
              const key = ev.toolCallId ?? ev.title ?? "tool";
              if (isEnd) {
                const entry = toolSteps.get(key);
                if (entry === undefined) return;
                toolSteps.delete(key);
                if (!shouldSendToolEnd(entry.startedAt, now)) return;
                const desc = toolSummary(ev.kind, ev.title, ev.purpose, ev.detail);
                const text = `✅ 步骤 ${entry.step} 完成：${desc}`;
                if (config.toolProgressItems && context.sendItem) {
                  emitProgress(
                    () =>
                      context.sendItem!(
                        {
                          type: MessageItemType.TOOL_CALL_RESULT,
                          create_time_ms: now,
                          is_completed: true,
                          tool_call_result_item: {
                            tool_name: toolName(ev),
                            tool_call_id: ev.toolCallId,
                            status: toolStatus(ev.status),
                          },
                        },
                        text,
                        { runId },
                      ).then((r) => {
                        if (!r.ok) throw new Error(r.error ?? "item fallback");
                        return r;
                      }),
                    { countBudget: false, visible: false },
                  );
                } else {
                  sendProgress(text);
                }
                return;
              }
              if (now - lastToolStartAt < 15000) return;
              const toolStartedAt = now;
              const nextStep = step + 1;
              const desc = toolSummary(ev.kind, ev.title, ev.purpose, ev.detail);
              const text = `${toolIcon(ev.kind)} 步骤 ${nextStep} 开始：${desc}`;
              const emitted =
                config.toolProgressItems && context.sendItem
                  ? emitProgress(
                      () =>
                        context.sendItem!(
                          {
                            type: MessageItemType.TOOL_CALL_START,
                            create_time_ms: now,
                            is_completed: false,
                            tool_call_start_item: {
                              tool_name: toolName(ev),
                              tool_call_id: ev.toolCallId,
                            },
                          },
                          text,
                          { runId },
                        ).then((r) => {
                          if (!r.ok) throw new Error(r.error ?? "item fallback");
                          return r;
                        }),
                      { countBudget: false, visible: false },
                    )
                  : sendProgress(text);
              if (!emitted) return;
              lastToolStartAt = now;
              step = nextStep;
              toolSteps.set(key, { step: nextStep, startedAt: toolStartedAt });
            } else if (ev.type === "thinking") {
              input.onEvent({ type: "thinking", at: now, text: ev.text });
            } else if (ev.type === "answer") {
              answerStartedRef.value = true;
              partialText += ev.text;
              input.onEvent({ type: "answer", at: now, text: ev.text });
            } else if (ev.type === "activity") {
              input.onEvent({ type: "activity", at: now });
            }
          },
          imgs,
          { signal: input.signal },
        );
      } finally {
        clearInterval(alarmTimer);
      }
    };

    await setTyping(typingTickets, account, to, cx(), 1);
    const keepAlive = setInterval(() => {
      void setTyping(typingTickets, account, to, cx(), 1).catch(() => {});
    }, 5000);
    try {
      let r: Awaited<ReturnType<typeof askBrainTurn>>;
      try {
        r = await attempt();
      } catch (e) {
        setTyping(typingTickets, account, to, cx(), 2).catch(() => {});
        if (isUserStop(e) || this.stopped || input.signal.aborted) {
          return {
            text: "",
            status: "stopped",
            meta: { stopped: true, partial: partialText },
          };
        }
        throw e;
      }
      await setTyping(typingTickets, account, to, cx(), 2);
      let answer = r.text;
      const delegationDispatched = delegation?.dispatchedSince(this.startedAt) === true;
      if (delegationDispatched && delegation) {
        const id = delegation.pendingTaskId(to);
        const note = delegation.pendingText(to);
        if (note && id !== undefined) {
          if (!answer.includes(`#${id}`)) answer = [answer, note].filter(Boolean).join("\n\n");
          else if (!answer.includes("拒绝"))
            answer = [answer, delegation.rejectHint()].filter(Boolean).join("\n\n");
        }
      }
      const imageNote = plan.kind === "text-only" ? plan.note : "";
      const inboundNote = prepared.failures.length
        ? `（有 ${prepared.failures.length} 个入站附件没能下载：${prepared.failures.join("、")}）`
        : "";
      log.info(`replied to ${to}: ${(answer || "").slice(0, 60)}`);
      return {
        text: answer,
        agent: r.agent,
        sessionId: r.sessionId,
        usage: r.usage ? { used: r.usage.used, size: r.usage.size } : undefined,
        status: "ok",
        meta: { imageNote, inboundNote, delegationDispatched },
      };
    } finally {
      clearInterval(keepAlive);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  formatOutcome(result: TurnAdapterResult, _spec: TurnSpec): TurnOutcomeDraft {
    if (result.status === "stopped") {
      const partial = typeof result.meta?.partial === "string" ? result.meta.partial : "";
      return {
        text: partial
          ? `⏹️ 已停止这一轮（以下是中断前已生成的内容）\n\n${partial}`
          : "⏹️ 已停止这一轮（会话还在，直接说下一件事就行）。",
        error: undefined,
      };
    }
    const imageNote = typeof result.meta?.imageNote === "string" ? result.meta.imageNote : "";
    const inboundNote = typeof result.meta?.inboundNote === "string" ? result.meta.inboundNote : "";
    const parts: string[] = [];
    if (imageNote) parts.push(imageNote);
    if (result.text) parts.push(result.text);
    if (inboundNote) parts.push(inboundNote);
    if (!parts.length && result.status === "ok") parts.push("（没有内容）");
    return {
      text: parts.join("\n\n"),
      error: result.status === "failed" ? result.text : undefined,
    };
  }
}

/** 大脑策略：沿用旧 Brain 的 5s/15s 心跳与分类重试口径。 */
export function createBrainTurnPolicy(ctx: DaemonContext): TurnPolicy {
  let heartbeatCount = 0;
  return {
    progress: {
      ackMs: 5_000,
      secondMs: 15_000,
      heartbeatMs: resolveBrainHeartbeatMs(ctx),
      maxProgressFailures: 3,
      ackText: "🤖 收到，正在处理…",
      secondText: "⏳ 仍在处理中…",
      heartbeatText: (elapsedMs) => {
        heartbeatCount += 1;
        return heartbeatCount === 1
          ? "🤔 还在思考/检索中…"
          : `⏳ 仍在处理中…（已 ${Math.round(elapsedMs / 1000)} 秒）`;
      },
    },
    retry: {
      maxAttempts: 3,
      shouldRetry(error, attempt) {
        const plan = brainFailurePlan(error);
        return attempt < plan.attemptLimit;
      },
    },
    retryNotice(error) {
      const plan = brainFailurePlan(error);
      return plan.category === "backend"
        ? "⚠️ 模型后端临时出错，正在重试…"
        : "⏳ 响应中断了，正在自动重试…";
    },
    formatError(error) {
      return brainErrorMessage(error, getAgent("brain").name);
    },
  };
}

function resolveBrainHeartbeatMs(ctx: DaemonContext): number {
  return resolveHeartbeatMs(
    ctx.config.heartbeatOverrideMs,
    heartbeatMs(),
    ctx.config.heartbeatDefaultMs,
  );
}
