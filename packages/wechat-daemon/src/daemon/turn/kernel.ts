import { readFileSync } from "node:fs";

import type {
  DeliveryReceipt,
  DeliveryTarget,
  InboundMessage,
  MessageRefInput,
  ReplyMedia,
  SendOpts,
  StageAttachmentResult,
  StagedAttachment,
  TurnAdapter,
  TurnAdapterResult,
  TurnDeps,
  TurnHandle,
  TurnOutcome,
  TurnPrompt,
  TurnRecordInput,
  TurnSpec,
  TurnStatus,
} from "./contracts.js";
import { attachmentMeta, inboundAttachments, inboundText } from "./inbound.js";
import type { ProgressContent } from "./progress.js";

export type RunTurnDeps = TurnDeps & {
  /** 兼容旧调用：错误路径把异常抛回调用方（内核仍会先 finalize）。 */
  rethrow?: boolean;
  /** 活动回合 key；默认 brain:<userId> / task:<taskId>。 */
  activeKey?: string;
};

/** 单回合暂存附件总大小上限，防止 20×200MB 全量 Buffer 打爆 daemon 堆内存。 */
export const MAX_STAGED_TOTAL_BYTES = 500 * 1024 * 1024;

function errText(e: unknown): string {
  return e instanceof Error ? (e.stack ?? e.message) : String(e);
}

function mediaBytes(media: ReplyMedia): Buffer | undefined {
  if (media.data) return media.data;
  if (!media.path) return undefined;
  try {
    return readFileSync(media.path);
  } catch {
    return undefined;
  }
}

function buildInputRefs(spec: TurnSpec): MessageRefInput[] {
  const refs: MessageRefInput[] = [];
  for (const msg of spec.inbound) {
    if (!msg.messageId) continue;
    refs.push({
      messageId: msg.messageId,
      direction: "in",
      userId: spec.userId,
      body: msg.text,
      quote: msg.quote,
      media: msg.attachments?.length ? attachmentMeta(msg.attachments, msg.messageId) : undefined,
      createdAt: msg.receivedAt,
    });
  }
  return refs;
}

/**
 * 通用回合内核：大脑与 worker 共用这一条路径。
 * 只依赖契约/出站/历史端口，不认识 task/ACP/SendPipeline 细节。
 */
export async function runTurn(spec: TurnSpec, deps: RunTurnDeps): Promise<TurnOutcome> {
  const now = deps.clock?.now ?? Date.now;
  const startedAt = spec.startedAt ?? now();
  const first = spec.inbound[0];
  const recordInput: TurnRecordInput = {
    userId: spec.userId,
    kind: spec.kind,
    agent: spec.agent,
    inputText: inboundText(spec.inbound),
    inboundMsgs: spec.inbound.length,
    quote: first?.quote,
    attachments: first?.attachments?.length
      ? attachmentMeta(first.attachments, first.messageId)
      : undefined,
    messageId: first?.messageId,
    origin: spec.origin,
    taskId: spec.taskId,
    sessionRef: spec.sessionRef,
    model: spec.model,
    startedAt,
    inboundRefs: buildInputRefs(spec),
  };

  let rec = deps.history.beginTurn(recordInput);
  let finalised = false;
  const finalize = (patch: Parameters<typeof rec.finalize>[0]) => {
    if (finalised) return;
    finalised = true;
    rec.finalize({ ...patch, endedAt: patch.endedAt ?? now() });
  };

  const receipts: DeliveryReceipt[] = [];
  let stopped = false;
  let stopReason: string | undefined;
  let askAbort: AbortController | undefined;
  let activeUnregister: (() => void) | undefined;
  let handle: TurnHandle | undefined;
  let staged: StagedAttachment[] = [];
  let discardedStaged = 0;
  let acceptingStage = false;

  const stageAttachment = (item: StagedAttachment): StageAttachmentResult => {
    if (!acceptingStage) {
      return {
        ok: false,
        code: "NO_ACTIVE_TURN",
        message: "当前回合已结束，不能继续暂存附件",
      };
    }
    const dup = staged.find((s) => s.sourceKey === item.sourceKey && s.kind === item.kind);
    if (dup) {
      return {
        ok: true,
        alreadyStaged: true,
        kind: dup.kind,
        name: dup.name,
        size: dup.size,
      };
    }
    if (staged.length >= 20) {
      return {
        ok: false,
        code: "TOO_MANY_FILES",
        message: "单个回合最多暂存 20 个附件",
      };
    }
    if (staged.reduce((sum, s) => sum + s.size, 0) + item.size > MAX_STAGED_TOTAL_BYTES) {
      return {
        ok: false,
        code: "TOO_LARGE",
        message: "单个回合暂存附件总大小超过上限（500 MB）",
      };
    }
    staged.push(item);
    return { ok: true, alreadyStaged: false, kind: item.kind, name: item.name, size: item.size };
  };

  const activeKey =
    deps.activeKey ?? (spec.taskId !== undefined ? `task:${spec.taskId}` : `brain:${spec.userId}`);
  const targetBase = {
    to: spec.to ?? spec.userId,
    ctx: spec.ctxToken,
    userId: spec.userId,
  };

  const progressTarget = (): DeliveryTarget => ({ ...targetBase, turnId: rec.turnId });
  const sendProgressContent = async (content: ProgressContent): Promise<DeliveryReceipt> => {
    if (content.kind === "item") {
      const r = await deps.delivery.sendItem(progressTarget(), content.item, content.fallbackText, {
        state: 1,
        runId: spec.runId,
      });
      receipts.push(r);
      return r;
    }
    const r = await deps.delivery.sendText(progressTarget(), content.text, {
      state: 1,
      runId: spec.runId,
    });
    receipts.push(r);
    return r;
  };

  handle = {
    turnId: rec.turnId,
    cwd: spec.cwd,
    recordInbound(msg: InboundMessage) {
      if (!msg.messageId) return;
      try {
        rec.recordMessageRef({
          messageId: msg.messageId,
          direction: "in",
          userId: spec.userId,
          body: msg.text,
          quote: msg.quote,
          media: msg.attachments?.length
            ? attachmentMeta(msg.attachments, msg.messageId)
            : undefined,
          createdAt: msg.receivedAt,
        });
      } catch {
        /* history is best-effort */
      }
    },
    stop(reason?: string) {
      stopped = true;
      stopReason = reason;
      acceptingStage = false;
      discardedStaged += staged.length;
      staged = [];
      askAbort?.abort(reason ?? "stopped");
      void deps.adapter.stop?.().catch(() => {});
    },
    stageAttachment,
  };

  let timers: ReturnType<typeof setTimeout>[] = [];
  let interval: ReturnType<typeof setInterval> | undefined;
  const clearTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
    if (interval) clearInterval(interval);
    interval = undefined;
  };

  let prompt: TurnPrompt | undefined;
  let result: TurnAdapterResult | undefined;
  let error: unknown;
  let attempts = 0;
  let timedOutStop = false;

  try {
    acceptingStage = true;
    activeUnregister = deps.activeTurns?.register(activeKey, handle!);
    const attachments = {
      attachments: inboundAttachments(spec.inbound),
      images: [] as Buffer[],
    };
    const p = deps.policy;
    const pcfg = p.progress;
    const notifyProgress = (content: ProgressContent) =>
      deps.progress.notify({
        userId: spec.userId,
        content,
        pauseNotice: pcfg.pauseNotice,
        maxFailures: pcfg.maxProgressFailures,
        send: sendProgressContent,
      });
    const reportProgress = (content: ProgressContent): boolean => {
      if (content.kind === "text" && !content.text) return false;
      return notifyProgress(content).accepted;
    };

    prompt = await deps.adapter.buildPrompt({
      spec,
      inbound: spec.inbound,
      attachments,
      context: {
        activeTurnId: rec.turnId,
        progress: {
          text: (text, opts) => reportProgress({ kind: "text", text, opts }),
          item: (item, fallbackText, opts) =>
            reportProgress({ kind: "item", item, fallbackText, opts }),
        },
      },
    });
    deps.progress.touch(spec.userId);
    let secondSent = false;
    const progressText = async (
      text: string | undefined,
      opts?: { countBudget?: boolean; visible?: boolean },
    ): Promise<void> => {
      if (!text) return;
      await notifyProgress({ kind: "text", text, opts }).settled;
    };

    if (pcfg.ackMs !== undefined) {
      const t = setTimeout(() => {
        if (secondSent || stopped) return;
        void progressText(pcfg.ackText ?? "🤖 收到，正在处理…");
      }, pcfg.ackMs);
      t.unref?.();
      timers.push(t);
    }
    if (pcfg.secondMs !== undefined) {
      const t = setTimeout(() => {
        if (secondSent || stopped) return;
        secondSent = true;
        void progressText(pcfg.secondText ?? "⏳ 仍在处理中…");
      }, pcfg.secondMs);
      t.unref?.();
      timers.push(t);
    }
    if (pcfg.heartbeatMs !== undefined && pcfg.heartbeatMs > 0) {
      interval = setInterval(() => {
        if (stopped) return;
        if (deps.progress.idleMs(spec.userId) < pcfg.heartbeatMs!) return;
        const elapsed = now() - startedAt;
        void progressText(
          pcfg.heartbeatText?.(elapsed) ?? `⏳ 仍在处理中…（已 ${Math.round(elapsed / 1000)} 秒）`,
        );
      }, pcfg.heartbeatMs);
      interval.unref?.();
    }

    const onEvent = (
      ev: Parameters<TurnAdapter["ask"]>[0]["onEvent"] extends (e: infer E) => void ? E : never,
    ) => {
      deps.progress.touch(spec.userId);
      rec.event(ev);
    };

    askAbort = new AbortController();
    const maxAttempts = Math.max(1, p.retry.maxAttempts);
    while (true) {
      if (stopped || askAbort.signal.aborted) {
        result = result ?? { text: "", status: "stopped" };
        break;
      }
      attempts += 1;
      try {
        result = await deps.adapter.ask({
          prompt,
          onEvent: (ev) => {
            onEvent(ev);
            if (ev.type === "tool" && ev.phase === "end" && pcfg.toolMinMs !== undefined) {
              // 工具结束提示由适配器/策略文案处理时不再重复；内核只负责把事件写入历史。
            }
          },
          signal: askAbort.signal,
        });
        if (stopped || askAbort.signal.aborted) {
          result = { ...result, status: result.status ?? "stopped" };
        }
        break;
      } catch (e) {
        const canRetry =
          !stopped &&
          attempts < maxAttempts &&
          !askAbort.signal.aborted &&
          p.retry.shouldRetry(e, attempts);
        rec.event({ type: canRetry ? "retry" : "error", at: now(), text: errText(e) });
        if (canRetry) {
          const notice = p.retryNotice?.(e, attempts);
          if (notice) await progressText(notice);
          continue;
        }
        error = e;
        break;
      }
    }
    clearTimers();

    let draftText: string;
    let draftMedia: ReplyMedia[] | undefined;
    let status: TurnStatus = "ok";
    if (error !== undefined) {
      if (stopped) {
        const partial =
          typeof (error as { partial?: unknown })?.partial === "string"
            ? (error as { partial: string }).partial
            : "";
        const draft = partial
          ? `⏹️ 已停止这一轮（以下是中断前已生成的内容）\n\n${partial}`
          : "⏹️ 已停止这一轮（会话还在，直接说下一件事就行）。";
        draftText = draft;
        status = "stopped";
      } else {
        draftText = p.formatError(error);
        status = "failed";
      }
    } else {
      const r = result ?? { text: "" };
      const draft = deps.adapter.formatOutcome?.(r, spec) ?? { text: r.text, media: r.media };
      draftText = draft.text ?? r.text ?? "";
      draftMedia = draft.media ?? r.media;
      if (draft.error) status = "failed";
      if (r.status) status = r.status;
      if (stopped) status = r.status ?? "stopped";
    }

    if (error === undefined && result && deps.adapter.formatOutcome) {
      // 此时 draft 已在上面生成，保留额外 metadata 由 finalize 使用。
    }

    const target: DeliveryTarget = { ...targetBase, turnId: rec.turnId };
    const opts: SendOpts = {
      state: 2,
      runId: spec.runId,
      fallbackToken: undefined,
      mustDeliver: true,
    };
    let sentMedia = 0;
    let sentText: string | undefined;
    acceptingStage = false;
    const shouldDiscard = stopped || status !== "ok";
    const droppedStaged = shouldDiscard ? Math.max(discardedStaged, staged.length) : 0;
    const stagedForSend = shouldDiscard ? [] : staged;
    staged = [];
    if (droppedStaged > 0) {
      draftText = [draftText, `（已丢弃 ${droppedStaged} 个暂存的附件，未发送。）`]
        .filter(Boolean)
        .join("\n\n");
    }

    if (deps.adapter.replyMode === "reply-media" && (draftText || stagedForSend.length > 0)) {
      const parsed = await deps.delivery.sendReplyMedia(target, draftText, opts, stagedForSend);
      receipts.push(...parsed.receipts);
      sentMedia =
        parsed.mediaCount ??
        parsed.receipts.filter((r) => r.ok && (r.kind === "image" || r.kind === "file")).length;
      draftText = parsed.sentText;
    } else {
      const pendingMedia: ReplyMedia[] = [
        ...stagedForSend.map((s) => ({ kind: s.kind, name: s.name, data: s.data })),
        ...(draftMedia ?? []),
      ];
      for (const media of pendingMedia) {
        const bytes = mediaBytes(media);
        if (media.kind === "image") {
          if (!bytes) continue;
          try {
            const r = await deps.delivery.sendImage(target, bytes, opts);
            receipts.push(r);
            if (r.ok) sentMedia += 1;
          } catch (e) {
            if (deps.rethrow) throw e;
            receipts.push({ ok: false, kind: "image", media, error: String(e), sentAt: now() });
          }
        } else {
          const rr: ReplyMedia = bytes && !media.data ? { ...media, data: bytes } : media;
          try {
            const r = await deps.delivery.sendFile(target, rr, opts);
            receipts.push(r);
            if (r.ok) sentMedia += 1;
          } catch (e) {
            if (deps.rethrow) throw e;
            receipts.push({ ok: false, kind: "file", media: rr, error: String(e), sentAt: now() });
          }
        }
      }
    }

    if (draftText) {
      if (
        opts.fallbackToken === undefined &&
        (spec as TurnSpec & { fallbackToken?: string }).fallbackToken
      ) {
        opts.fallbackToken = (spec as TurnSpec & { fallbackToken?: string }).fallbackToken;
      }
      try {
        const r = await deps.delivery.sendText(target, draftText, opts);
        receipts.push(r);
        if (r.ok && r.kind === "md") sentMedia += 1;
        if (r.ok) sentText = r.body ?? draftText;
      } catch (e) {
        if (deps.rethrow) throw e;
        receipts.push({ ok: false, kind: "text", error: String(e), sentAt: now() });
      }
    } else if (sentMedia === 0) {
      // 空回复兜底：ok 回合什么都没产出按失败处理，不再给用户发「（没有内容）」。
      // 正常的空回合在适配器层已抛错（acpTurnEmpty），这里只兜底「调过工具但没留下文字/媒体」的漏网情况。
      if (status === "ok") {
        status = "failed";
        draftText = p.formatError(new Error("agent 没有返回任何内容"));
      } else {
        draftText = "（没有内容）";
      }
      try {
        const r = await deps.delivery.sendText(target, draftText, opts);
        receipts.push(r);
        if (r.ok) sentText = r.body ?? draftText;
      } catch (e) {
        if (deps.rethrow) throw e;
        sentText = draftText;
      }
    }

    const outcome: TurnOutcome = {
      status,
      sentText,
      outMedia: sentMedia,
      error: error !== undefined ? errText(error) : status === "failed" ? draftText : undefined,
      usage: result?.usage,
      sessionId: result?.sessionId,
      receipts,
      meta: result?.meta,
    };
    finalize({
      status,
      sessionId: result?.sessionId,
      agent: result?.agent,
      model: spec.model,
      injected: prompt.injected,
      error: outcome.error,
      sentText,
      outMedia: sentMedia,
      usage: result?.usage,
      attempts,
      endedAt: now(),
    });
    return outcome;
  } catch (e) {
    clearTimers();
    acceptingStage = false;
    staged = [];
    finalize({
      status: stopped ? "stopped" : "failed",
      error: errText(e),
      injected: prompt?.injected,
      sentText: undefined,
      outMedia: 0,
      attempts,
      endedAt: now(),
    });
    if (deps.rethrow) throw e;
    return {
      status: stopped ? "stopped" : "failed",
      error: errText(e),
      receipts,
      meta: undefined,
    };
  } finally {
    clearTimers();
    activeUnregister?.();
    if (timedOutStop) handle?.stop(stopReason);
  }
}
