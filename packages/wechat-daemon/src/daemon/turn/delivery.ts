import { MessageState, type MediaKind, type MessageItem } from "@wemind/wechat-ilink-core";

import type { HistoryStore } from "../../history/store.js";
import {
  attachmentFailureNote,
  isSensitiveFilePath,
  type AttachmentFailure,
} from "../messaging/attachments.js";
import { canSendMedia, imageFailureNote, type ImageFailure } from "../messaging/image-reply.js";
import type {
  PendingSensitiveAttachment,
  SensitiveAllowStore,
} from "../messaging/sensitive-allow.js";
import type { SendPipeline, SendResult } from "../messaging/send-pipeline.js";
import type {
  DeliveryPort,
  DeliveryReceipt,
  DeliveryReceiptKind,
  DeliveryTarget,
  ReplyMedia,
  SendOpts,
  StagedAttachment,
} from "./contracts.js";

export type DeliveryServiceDeps = {
  pipeline: SendPipeline;
  /** 可选：传了就在每个成功回执上自动登记 chat_message_refs（direction=out）。 */
  refs?: Pick<HistoryStore, "addMessageRef">;
  sensitiveAllow?: Pick<SensitiveAllowStore, "active" | "rememberPending">;
  consecLimit?: number;
  now?: () => number;
};

function kindOf(res: SendResult, fallback: DeliveryReceiptKind): DeliveryReceiptKind {
  if (res.kind === "md") return "md";
  if (res.kind === "image") return "image";
  if (res.kind === "file" || res.kind === "video") return "file";
  if (res.kind === "item") return "item";
  if (res.kind === "text") return "text";
  return fallback;
}

/** 入库只留描述字段，绝不把 Buffer 的原始字节写进 chat_message_refs.media。 */
export function mediaForRecord(media?: ReplyMedia): ReplyMedia | undefined {
  if (!media) return undefined;
  const out: ReplyMedia = { kind: media.kind };
  if (media.name !== undefined) out.name = media.name;
  if (media.path !== undefined) out.path = media.path;
  if (media.mime !== undefined) out.mime = media.mime;
  const size = media.size ?? media.data?.length;
  if (size !== undefined) out.size = size;
  return out;
}

/**
 * 统一出站口：包住 SendPipeline，不改串行链/预算/挂起算法；
 * 入口只返回结构化 DeliveryReceipt，并按 messageId 自动登记引用索引。
 */
export class DeliveryService implements DeliveryPort {
  private readonly pipeline: SendPipeline;
  private readonly refs?: Pick<HistoryStore, "addMessageRef">;
  private readonly now: () => number;
  private readonly sensitiveAllow: Pick<SensitiveAllowStore, "active"> &
    Partial<Pick<SensitiveAllowStore, "rememberPending">>;
  private readonly consecLimit: number;

  constructor(deps: DeliveryServiceDeps) {
    this.pipeline = deps.pipeline;
    this.refs = deps.refs;
    this.now = deps.now ?? Date.now;
    this.sensitiveAllow = deps.sensitiveAllow ?? { active: () => false, rememberPending: () => 0 };
    this.consecLimit = deps.consecLimit ?? Number.POSITIVE_INFINITY;
  }

  private finish(
    target: DeliveryTarget,
    res: SendResult,
    fallbackKind: DeliveryReceiptKind,
    media?: ReplyMedia,
  ): DeliveryReceipt {
    const kind = kindOf(res, fallbackKind);
    const receipt: DeliveryReceipt = {
      ok: res.ok,
      messageId: res.messageId,
      kind,
      body: res.sentText,
      media,
      error: res.ok ? undefined : String(res.error ?? "发送失败"),
      sentAt: this.now(),
    };
    this.record(target, receipt);
    return receipt;
  }

  private bumpBudget(userId: string): void {
    const fn = (this.pipeline as unknown as { budgetOf?: (to: string) => { count: number } })
      .budgetOf;
    if (fn) fn.call(this.pipeline, userId).count += 1;
  }

  private record(target: DeliveryTarget, receipt: DeliveryReceipt): void {
    if (!receipt.ok || !receipt.messageId || !this.refs) return;
    try {
      this.refs.addMessageRef(target.turnId ?? null, {
        messageId: receipt.messageId,
        direction: "out",
        userId: target.userId,
        body: receipt.body,
        media: mediaForRecord(receipt.media),
        createdAt: receipt.sentAt,
      });
    } catch {
      /* 记录是旁路能力，失败不影响发送 */
    }
  }

  async sendText(
    target: DeliveryTarget,
    text: string,
    opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    this.bumpBudget(target.userId);
    const onError =
      opts.mustDeliver || opts.onError
        ? (e: unknown): void => {
            if (opts.mustDeliver) {
              this.pipeline.holdUndelivered(target.to, text, e, true, target.turnId);
            }
            opts.onError?.(e);
          }
        : undefined;
    const res = await this.pipeline.sendOrdered(
      target.to,
      target.ctx,
      text,
      opts.state ?? MessageState.FINISH,
      opts.fallbackToken,
      onError,
      opts.runId,
    );
    return this.finish(
      target,
      res,
      "text",
      res.ok && res.kind === "md"
        ? { kind: "markdown", size: Buffer.byteLength(text, "utf8") }
        : undefined,
    );
  }

  async sendMarkdown(
    target: DeliveryTarget,
    text: string,
    opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    this.bumpBudget(target.userId);
    const onError =
      opts.mustDeliver || opts.onError
        ? (e: unknown): void => {
            if (opts.mustDeliver) {
              this.pipeline.holdUndelivered(target.to, text, e, true, target.turnId);
            }
            opts.onError?.(e);
          }
        : undefined;
    const res = await this.pipeline.sendMdOrdered(
      target.to,
      target.ctx,
      text,
      opts.fallbackToken,
      onError,
    );
    return this.finish(
      target,
      res,
      "md",
      res.ok ? { kind: "markdown", size: Buffer.byteLength(text, "utf8") } : undefined,
    );
  }

  async sendImage(
    target: DeliveryTarget,
    image: Buffer,
    _opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    this.bumpBudget(target.userId);
    const res = await this.pipeline.sendImageOrdered(target.to, target.ctx, image);
    return this.finish(target, res, "image", { kind: "image", size: image.length });
  }

  async sendFile(
    target: DeliveryTarget,
    file: ReplyMedia,
    _opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    if (!file.data) {
      return {
        ok: false,
        kind: "file",
        media: file,
        error: "文件内容为空",
        sentAt: this.now(),
      };
    }
    const mediaKind: MediaKind = file.kind === "video" ? "video" : "file";
    this.bumpBudget(target.userId);
    const res = await this.pipeline.sendFileOrdered(
      target.to,
      target.ctx,
      file.data,
      file.name ?? (file.kind === "video" ? "video.mp4" : "file.bin"),
      mediaKind,
    );
    return this.finish(target, res, "file", file);
  }

  async sendItem(
    target: DeliveryTarget,
    item: MessageItem,
    fallbackText?: string,
    _opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    const res = await this.pipeline.sendItemOrdered(
      target.to,
      target.ctx,
      item,
      fallbackText,
      () => this.bumpBudget(target.userId),
      _opts.runId,
    );
    return this.finish(target, res, "item");
  }

  async sendNotice(
    target: DeliveryTarget,
    text: string,
    opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    const res = await this.pipeline.sendNotice(target.to, target.ctx, text, opts.fallbackToken);
    return this.finish(target, res, "notice");
  }

  async sendReplyMedia(
    target: DeliveryTarget,
    rawText: string,
    opts: SendOpts = {},
    staged: StagedAttachment[] = [],
  ): Promise<{ sentText: string; receipts: DeliveryReceipt[]; mediaCount: number }> {
    const receipts: DeliveryReceipt[] = [];
    const failedImgs: ImageFailure[] = [];
    const failedAttachments: AttachmentFailure[] = [];
    const blockedSensitive: PendingSensitiveAttachment[] = [];
    let mediaCount = 0;

    const isSensitiveSource = (sourceKey: string) =>
      !/^https?:\/\//i.test(sourceKey) && isSensitiveFilePath(sourceKey);

    for (const item of staged) {
      const sensitiveSource = isSensitiveSource(item.sourceKey);
      if (item.kind === "image") {
        // 图片通道始终不放行敏感文件，即使「允许敏感文件」窗口开着。
        if (sensitiveSource) {
          failedImgs.push({ src: item.sourceKey, reason: "sensitive" });
          continue;
        }
      } else if (sensitiveSource && !this.sensitiveAllow.active()) {
        // 发送阶段复检敏感窗口：提交时放行、回合末窗口已过期的情况按现有规则拦下。
        blockedSensitive.push({ src: item.sourceKey, kind: item.kind });
        failedAttachments.push({ src: item.sourceKey, reason: "sensitive" });
        continue;
      }
      if (!canSendMedia(this.pipeline.budgetOf(target.userId).count, this.consecLimit)) {
        if (item.kind === "image") failedImgs.push({ src: item.sourceKey, reason: "budget" });
        else failedAttachments.push({ src: item.sourceKey, reason: "budget" });
        continue;
      }

      if (item.kind === "image") {
        try {
          const r = await this.sendImage(target, item.data, opts);
          receipts.push(r);
          if (r.ok) mediaCount += 1;
          else failedImgs.push({ src: item.sourceKey, reason: "send" });
        } catch (e) {
          receipts.push({
            ok: false,
            kind: "image",
            media: { kind: "image", name: item.name, size: item.size },
            error: String(e),
            sentAt: this.now(),
          });
          failedImgs.push({ src: item.sourceKey, reason: "send" });
        }
        continue;
      }

      try {
        const r = await this.sendFile(
          target,
          { kind: item.kind === "video" ? "video" : "file", name: item.name, data: item.data },
          opts,
        );
        receipts.push(r);
        if (r.ok) mediaCount += 1;
        else failedAttachments.push({ src: item.sourceKey, reason: "send" });
      } catch (e) {
        receipts.push({
          ok: false,
          kind: "file",
          media: { kind: item.kind, name: item.name, size: item.size },
          error: String(e),
          sentAt: this.now(),
        });
        failedAttachments.push({ src: item.sourceKey, reason: "send" });
      }
    }

    if (blockedSensitive.length > 0) {
      this.sensitiveAllow.rememberPending?.(target.userId, blockedSensitive);
    }
    const note = [imageFailureNote(failedImgs), attachmentFailureNote(failedAttachments)]
      .filter(Boolean)
      .join("\n\n");
    const sentText = note ? [rawText, note].filter(Boolean).join("\n\n") : rawText;
    return { sentText, receipts, mediaCount };
  }
}
