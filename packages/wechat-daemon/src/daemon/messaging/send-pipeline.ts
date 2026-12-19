import {
  MessageState,
  type MediaKind,
  type MessageItem,
  type SendReceipt,
} from "@wemind/wechat-ilink-core";

import type { LeveledLog } from "../../shared/io/leveled-log.js";
import { LONG_REPLY_THRESHOLD, replyBytes } from "./md-reply.js";
import { PENDING_PUSH_MAX_TRIES, PendingPushes } from "./pending-push.js";

/** 按收件人维护的连续发送预算（service 端按「距用户上一条消息」计）。 */
export type SendBudget = { count: number; awaiting: boolean };

/** 管道的统一结构化结果：成功与否、服务端 messageId、实际发出的文本。 */
export type SendResult = {
  ok: boolean;
  messageId?: string;
  sentText?: string;
  kind?: "text" | "md" | "image" | "file" | "video" | "item";
  error?: unknown;
};

export type SendPipelineDeps = {
  /** 发一条文本；实现方负责 ret=-2/传输错误的重试，本类只管排队、节流与失败后的挂起。 */
  sendText: (
    to: string,
    ctx: string | undefined,
    text: string,
    state: number,
    fallbackToken?: string,
    runId?: string,
  ) => Promise<string | undefined>;
  /** 发一张图；失败直接抛错（图片无法挂起补发）。 */
  sendImage: (to: string, ctx: string | undefined, image: Buffer) => Promise<SendReceipt | void>;
  /** 发一个文件/视频；失败直接抛错（媒体无法挂起补发）。 */
  sendFile: (
    to: string,
    ctx: string | undefined,
    data: Buffer,
    fileName: string,
    kind: MediaKind,
  ) => Promise<SendReceipt | void>;
  /** 发一个结构化 item（工具进度 11/12 等）；失败时调用方可用文本回退。 */
  sendItem: (
    to: string,
    ctx: string | undefined,
    item: MessageItem,
    state?: number,
    runId?: string,
    requireMessageId?: boolean,
  ) => Promise<SendReceipt | void>;
  /** 把长回复作为 .md 文件发出；失败直接抛错（本类会回退为文本）。 */
  sendFileMd: (to: string, ctx: string | undefined, text: string) => Promise<SendReceipt | void>;
  /** 分类记录发送错误（会话过期要暂停账号等）。 */
  onSendError: (e: unknown) => void;
  /** 是否为 ret=-2 参数错误（限流或旧 token）。 */
  isParamError: (e: unknown) => boolean;
  log: LeveledLog;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minGapMs?: number;
  consecLimit?: number;
  /** 超过此**字节数**（UTF-8）的文本改发 `.md` 文件（`FINISH` 才转；`0`/负数 = 关闭，全按文本发）。 */
  mdThreshold?: number;
  pendingBatch?: number;
  pending?: PendingPushes;
  /** 补发出去/放弃的条目：从落盘清单里抹掉，重启后不会再重复补发。 */
  pendingDrop?: (to: string, text: string) => void;
  /** 让位/挂起条目补发成功后的回执登记（写 chat_message_refs）。 */
  onInternalSent?: (info: {
    to: string;
    text: string;
    messageId?: string;
    turnId?: number;
  }) => void;
};

/**
 * 外发管线：串行链 + 最小间隔 + 连发预算 + 旧 token 挂起/补发 + 回合末尾的让位队列。
 *
 * 抽成类是为了让这些编排可以脱离真实微信网络做单测：测试只注入假的 sendText/sendImage/sendFileMd 与可控时钟。
 */
export class SendPipeline {
  private readonly deps: Required<
    Omit<SendPipelineDeps, "pending" | "pendingDrop" | "onInternalSent">
  > & {
    pending: PendingPushes;
    pendingDrop?: (to: string, text: string) => void;
    onInternalSent?: (info: {
      to: string;
      text: string;
      messageId?: string;
      turnId?: number;
    }) => void;
  };
  private readonly budgets = new Map<string, SendBudget>();
  private readonly freshTokenUsers = new Set<string>();
  private readonly inflightSends = new Map<string, number>();
  private readonly deferredTaskPushes = new Map<string, { text: string; turnId?: number }[]>();
  private replyChain: Promise<void> = Promise.resolve();
  private lastSendAt = 0;

  constructor(deps: SendPipelineDeps) {
    this.deps = {
      ...deps,
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      minGapMs: deps.minGapMs ?? 1500,
      consecLimit: deps.consecLimit ?? 10,
      mdThreshold: deps.mdThreshold ?? LONG_REPLY_THRESHOLD,
      pendingBatch: deps.pendingBatch ?? 5,
      pending: deps.pending ?? new PendingPushes(),
    };
  }

  get consecLimit(): number {
    return this.deps.consecLimit;
  }

  /** 该收件人的连发预算；调用方可直接读写 `count`/`awaiting`（与拆分前的模块级对象语义一致）。 */
  budgetOf(to: string): SendBudget {
    let b = this.budgets.get(to);
    if (!b) {
      b = { count: 0, awaiting: false };
      this.budgets.set(to, b);
    }
    return b;
  }

  /** 本进程已收到过该用户的消息 = 手里是这一进程拿到的 token，此后它的 -2 属于限流、不再挂起。 */
  markFresh(to: string): void {
    this.freshTokenUsers.add(to);
  }

  isFresh(to: string): boolean {
    return this.freshTokenUsers.has(to);
  }

  inflightCount(to: string): number {
    return this.inflightSends.get(to) ?? 0;
  }

  pendingCount(to: string): number {
    return this.deps.pending.size(to);
  }

  private trackInflight(to: string, delta: number): void {
    const n = this.inflightCount(to) + delta;
    if (n > 0) this.inflightSends.set(to, n);
    else this.inflightSends.delete(to);
  }

  private async waitGap(): Promise<void> {
    const wait = this.deps.minGapMs - (this.deps.now() - this.lastSendAt);
    if (wait > 0) await this.deps.sleep(wait);
  }

  /** 串行排队一条外发；`onError` 用于「必须送达」的调用方接管失败（挂起/重挂）。 */
  sendOrdered(
    to: string,
    ctx: string | undefined,
    text: string,
    state: number = MessageState.FINISH,
    fallbackToken?: string,
    onError?: (e: unknown) => void,
    runId?: string,
  ): Promise<SendResult> {
    let result: SendResult = { ok: false, sentText: text };
    this.trackInflight(to, 1);
    const task = this.replyChain
      .then(async () => {
        await this.waitGap();
        // 长内容统一在这里转 .md：调用方（最终答案、任务推送、指令回执、系统通知）不再各自判断阈值。
        if (
          state === MessageState.FINISH &&
          this.deps.mdThreshold > 0 &&
          replyBytes(text) > this.deps.mdThreshold
        ) {
          this.deps.log(
            "info",
            `text too long, send as md: chars=${text.length} bytes=${replyBytes(text)} threshold=${this.deps.mdThreshold}`,
          );
          try {
            const receipt = await this.deps.sendFileMd(to, ctx, text);
            result = { ok: true, messageId: receipt?.messageId, sentText: text, kind: "md" };
          } catch (e) {
            // 不再回退发原文：能走到这里的 text 按定义就超过单条上限（16384 字节），回退必被 -2 拒，
            // 用户既拿不到文件也拿不到文本。改成直接报错 → 调用方 `holdUndelivered` 挂起，等 token 恢复后补发。
            this.deps.log(
              "warn",
              `send md file failed (bytes=${replyBytes(text)}): ${String(e)} → 交给调用方挂起，不回退原文`,
            );
            this.deps.onSendError(e);
            onError?.(e);
            result = { ok: false, sentText: text, kind: "text", error: e };
          }
        } else {
          try {
            const msgId = await this.deps.sendText(to, ctx, text, state, fallbackToken, runId);
            result = { ok: true, messageId: msgId || undefined, sentText: text, kind: "text" };
          } catch (e) {
            this.deps.onSendError(e);
            onError?.(e);
            result = { ok: false, sentText: text, kind: "text", error: e };
          }
        }
        this.lastSendAt = this.deps.now();
      })
      // 串行链不能因为一次意外抛错而永久卡死（后续 .then 全被跳过，所有消息静默不发）
      .catch((e) => this.deps.log("error", "send chain error:", String(e)))
      .finally(() => this.trackInflight(to, -1));
    this.replyChain = task;
    return task.then(() => result);
  }

  /** 媒体发送的公共串行编排：与文本共用串行链和最小间隔，失败返回 false。 */
  private async sendMediaOrdered(
    to: string,
    sender: () => Promise<SendReceipt | void>,
    label: string,
    sentText?: string,
    kind?: SendResult["kind"],
  ): Promise<SendResult> {
    let result: SendResult = { ok: false, sentText, kind };
    this.trackInflight(to, 1);
    const task = this.replyChain
      .then(async () => {
        await this.waitGap();
        try {
          const receipt = await sender();
          result = { ok: true, messageId: receipt?.messageId, sentText, kind };
        } catch (e) {
          this.deps.onSendError(e);
          result = { ok: false, sentText, kind, error: e };
        }
        this.lastSendAt = this.deps.now();
      })
      .catch((e) => {
        result = { ok: false, sentText, kind, error: e };
        this.deps.log("error", `${label} chain error:`, String(e));
      })
      .finally(() => this.trackInflight(to, -1));
    this.replyChain = task;
    await task;
    return result;
  }

  /**
   * 发一张图片：与文本共用串行链和最小间隔，避免图片与进度/任务推送并发乱序。
   * 返回是否发出——图片无法像文本那样挂起补发（没有可重放的文本），失败由调用方在文字里附原链接。
   */
  sendImageOrdered(to: string, ctx: string | undefined, image: Buffer): Promise<SendResult> {
    return this.sendMediaOrdered(
      to,
      () => this.deps.sendImage(to, ctx, image),
      "send image",
      undefined,
      "image",
    );
  }

  /** 发一个文件/视频；语义与 sendImageOrdered 相同。 */
  sendFileOrdered(
    to: string,
    ctx: string | undefined,
    data: Buffer,
    fileName: string,
    kind: MediaKind,
  ): Promise<SendResult> {
    return this.sendMediaOrdered(
      to,
      () => this.deps.sendFile(to, ctx, data, fileName, kind),
      "send file",
      fileName,
      kind === "video" ? "video" : "file",
    );
  }

  /**
   * 发一个结构化进度 item；失败时回退成一条文本进度（同一串行位，不额外等间隔）。
   * item 本身不占连发额度，但回退文本是用户可见消息：`onFallback` 在文本确实发出后由调用方补记账。
   * 返回是否至少有一种形式发出。
   */
  async sendItemOrdered(
    to: string,
    ctx: string | undefined,
    item: MessageItem,
    fallbackText?: string,
    onFallback?: () => void,
    runId?: string,
  ): Promise<SendResult> {
    return this.sendMediaOrdered(
      to,
      async () => {
        try {
          // 真机（2026-11-09）客户端不显示用 GENERATING 发送的工具 item；官方 2.4.10 示例与实现都用 FINISH，这里对齐。
          // 文本进度仍用 GENERATING（FINISH 会结束当前发送窗口），只有结构化 item 用 FINISH。
          // 工具进度 item 必须要求服务端分配 message_id，否则客户端不渲染。
          const receipt = await this.deps.sendItem(to, ctx, item, MessageState.FINISH, runId, true);
          return receipt;
        } catch (e) {
          // 回退成功就不算投递失败；真正失败由 sendMediaOrdered 统一交给 onSendError。
          if (!fallbackText) throw e;
          this.deps.log("warn", "send item failed, fallback to text:", String(e));
          const msgId = await this.deps.sendText(
            to,
            ctx,
            fallbackText,
            MessageState.GENERATING,
            undefined,
            runId,
          );
          // 只有文本真的发出去才记账：item 不占额度、不抑制固定提示，回退文本要按可见进度补上。
          onFallback?.();
          return { messageId: msgId || undefined };
        }
      },
      "send item",
      undefined,
      "item",
    );
  }

  /**
   * 发一条「必须送达」的答复：先计入连发额度再排队。
   * 计数后仍走同一条串行链，保证与进度/答案不乱序、遵守最小间隔。
   */
  sendNotice(
    to: string,
    ctx: string | undefined,
    text: string,
    fallbackToken?: string,
  ): Promise<SendResult> {
    this.budgetOf(to).count += 1;
    return this.sendOrdered(to, ctx, text, MessageState.FINISH, fallbackToken, (e) =>
      this.holdUndelivered(to, text, e, true),
    );
  }

  /** 把长回复作为 .md 文件发送（走同一串行链+节流）；发文件失败交给调用方的 `onError`（挂起补发）。 */
  sendMdOrdered(
    to: string,
    ctx: string | undefined,
    finalText: string,
    fallbackToken?: string,
    onError?: (e: unknown) => void,
  ): Promise<SendResult> {
    let result: SendResult = { ok: false, sentText: finalText };
    this.trackInflight(to, 1);
    const task = this.replyChain
      .then(async () => {
        await this.waitGap();
        try {
          const receipt = await this.deps.sendFileMd(to, ctx, finalText);
          result = { ok: true, messageId: receipt?.messageId, sentText: finalText, kind: "md" };
        } catch (e) {
          // 同 `sendOrdered`：原文一定超单条上限，回退必被 -2 拒，直接交给调用方挂起补发。
          this.deps.log(
            "warn",
            `send md file failed (bytes=${replyBytes(finalText)}): ${String(e)} → 交给调用方挂起，不回退原文`,
          );
          this.deps.onSendError(e);
          onError?.(e);
          result = { ok: false, sentText: finalText, kind: "md", error: e };
        }
        this.lastSendAt = this.deps.now();
      })
      .catch((e) => this.deps.log("error", "send md chain error:", String(e)))
      .finally(() => this.trackInflight(to, -1));
    this.replyChain = task;
    return task.then(() => result);
  }

  /**
   * -2 时把「必须送达」的内容挂起，等该用户下一条消息补发。
   *
   * 进度提示可以丢（`mustDeliver=false`）；最终答案、任务结果和回执必须传 `true`：
   * 本进程拿到新 token 后仍可能被限流，不能因为「不是旧 token」就把答案丢掉。
   * 旧 token 的 -2 不论是否必须送达都挂起。
   */
  holdUndelivered(
    to: string,
    text: string,
    e: unknown,
    mustDeliver = false,
    turnId?: number,
  ): void {
    if (!this.deps.isParamError(e)) return;
    const oldToken = !this.freshTokenUsers.has(to);
    if (!oldToken && !mustDeliver) return;
    const n = this.deps.pending.push(to, text, 0, turnId);
    this.deps.pendingDrop?.(to, text); // 落盘
    this.deps.log(
      "warn",
      `send -2（${oldToken ? "旧 token" : "限流"}）→ 挂起，累计 ${n} 条，等该用户下一条消息补发（${to}）`,
    );
  }

  /** 补发又失败：重新挂起，试够上限就放弃——防一条永远被服务端拒绝的内容每次发消息都拖着串行链。 */
  requeueHeld(to: string, text: string, tries: number, e: unknown, turnId?: number): void {
    const n = tries + 1;
    if (n >= PENDING_PUSH_MAX_TRIES) {
      this.deps.log(
        "error",
        `补发 ${n} 次仍失败 → 放弃这条挂起的推送（${to}）：${text.slice(0, 40)}（原因：${e instanceof Error ? e.message : String(e)}）`,
      );
      this.deps.pendingDrop?.(to, text); // 放弃了：从落盘清单里也抹掉
      return;
    }
    const size = this.deps.pending.push(to, text, n, turnId);
    this.deps.pendingDrop?.(to, text);
    this.deps.log("warn", `补发 ${n} 次仍失败 → 重新挂起，累计 ${size} 条（${to}）`);
  }

  /** 新 token 到了：按序补发，受单轮批量与「给最终答案留两条」双重限制；剩下的留给后续消息。 */
  flushHeldPushes(to: string, token: string): void {
    const room = Math.max(0, this.deps.consecLimit - 2 - this.budgetOf(to).count);
    if (room === 0) {
      this.deps.log(
        "info",
        `挂起 ${this.deps.pending.size(to)} 条，但本回合连发额度已不够 → 留给后续消息补发（${to}）`,
      );
      return;
    }
    const held = this.deps.pending.take(to, Math.min(this.deps.pendingBatch, room));
    if (held.length === 0) return;
    // 补发出去就直接从待发清单里抹掉（重启后不会再重复补）
    for (const h of held) this.deps.pendingDrop?.(to, h.text);
    const rest = this.deps.pending.size(to);
    this.deps.log(
      "info",
      `新 token 已到 → 补发挂起消息 ${held.length} 条（${to}）${rest > 0 ? `，还有 ${rest} 条排在后续消息` : ""}`,
    );
    for (const item of held) {
      this.budgetOf(to).count += 1;
      void this.sendOrdered(to, token, item.text, MessageState.FINISH, token, (e) =>
        this.requeueHeld(to, item.text, item.tries, e, item.turnId),
      ).then((r) => {
        if (r.ok && r.messageId) {
          this.deps.onInternalSent?.({
            to,
            text: r.sentText ?? item.text,
            messageId: r.messageId,
            turnId: item.turnId,
          });
        }
      });
    }
  }

  /** 大脑回合接近连发上限时，任务推送先让出最后一条额度给最终答案。 */
  deferTaskPush(to: string, text: string, turnId?: number): number {
    const list = this.deferredTaskPushes.get(to) ?? [];
    list.push({ text, turnId });
    this.deferredTaskPushes.set(to, list);
    return list.length;
  }

  takeDeferredTaskPushes(to: string): { text: string; turnId?: number }[] {
    const list = this.deferredTaskPushes.get(to);
    if (!list) return [];
    this.deferredTaskPushes.delete(to);
    return list;
  }

  /** 回合结束后补发被让位的任务推送：还有额度就立刻发；没有就转挂起队列，等该用户下一条消息。 */
  flushDeferredTaskPushes(to: string, token: string | undefined, finalSendFailed: boolean): void {
    const items = this.takeDeferredTaskPushes(to);
    if (items.length === 0) return;
    const b = this.budgetOf(to);
    for (const item of items) {
      const text = item.text;
      if (!finalSendFailed && b.count < this.deps.consecLimit) {
        b.count += 1;
        void this.sendOrdered(to, token, text, MessageState.FINISH, token, (e) =>
          this.holdUndelivered(to, text, e, true, item.turnId),
        ).then((r) => {
          if (r.ok && r.messageId) {
            this.deps.onInternalSent?.({
              to,
              text: r.sentText ?? text,
              messageId: r.messageId,
              turnId: item.turnId,
            });
          }
        });
      } else {
        // 让位后又没额度：也走挂起队列，并且**落盘**——原来这里只 `pending.push`，
        // 重启后这条答复就没了（7055f70 修过的正是这个坑）。
        // 直接 push 而不用 holdUndelivered：后者的形状是给「发送被 -2 拒」用的，它拿 `pendingDrop` 当「落盘」调用，
        // 而 boot 里 `pendingDrop` 直接绑到 `PendingPushStore.save()`——先 push 再 save 才写得进磁盘。
        const n = this.deps.pending.push(to, text, 0, item.turnId);
        this.deps.pendingDrop?.(to, text);
        this.deps.log(
          "info",
          `任务推送让位后仍无额度 → 挂起，等该用户下一条消息补发（累计 ${n} 条，${to}）`,
        );
      }
    }
  }

  /** 等串行链上已排队的发送全部落定（测试用；运行代码无需调用）。 */
  async idle(): Promise<void> {
    await this.replyChain;
  }
}
