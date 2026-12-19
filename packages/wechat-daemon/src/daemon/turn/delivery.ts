import { MessageState, type MediaKind, type MessageItem } from "@wemind/wechat-ilink-core";

import type { HistoryStore } from "../../history/store.js";
import {
  attachmentFailureNote,
  extractAttachments,
  isSensitiveFileError,
  resolveAttachment,
  type AttachmentFailure,
} from "../messaging/attachments.js";
import {
  canSendMedia,
  extractImages,
  imageFailureNote,
  resolveImageBytes,
  type ImageFailure,
} from "../messaging/image-reply.js";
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
  ): Promise<{ sentText: string; receipts: DeliveryReceipt[]; mediaCount: number }> {
    const receipts: DeliveryReceipt[] = [];
    const { images: replyImages, text: cleaned } = extractImages(rawText || "");
    const failedImgs: ImageFailure[] = [];
    let mediaCount = 0;
    for (const im of replyImages) {
      let buf: Buffer;
      try {
        buf = await resolveImageBytes(im.src);
      } catch {
        failedImgs.push({ src: im.src, reason: "download" });
        continue;
      }
      if (!canSendMedia(this.pipeline.budgetOf(target.userId).count, this.consecLimit)) {
        failedImgs.push({ src: im.src, reason: "budget" });
        continue;
      }
      const r = await this.sendImage(target, buf, opts);
      receipts.push(r);
      if (r.ok) mediaCount += 1;
      else failedImgs.push({ src: im.src, reason: "send" });
    }

    const { attachments: replyAttachments, text: cleanedText } = extractAttachments(cleaned);
    const failedAttachments: AttachmentFailure[] = [];
    const blockedSensitive: PendingSensitiveAttachment[] = [];
    for (const attachment of replyAttachments) {
      let resolved;
      try {
        resolved = resolveAttachment(attachment, undefined, {
          allowSensitive: this.sensitiveAllow.active(),
        });
      } catch (e) {
        if (isSensitiveFileError(e)) {
          blockedSensitive.push({ src: attachment.src, kind: attachment.kind });
          failedAttachments.push({ src: attachment.src, reason: "sensitive" });
        } else {
          failedAttachments.push({ src: attachment.src, reason: "read" });
        }
        continue;
      }
      if (!canSendMedia(this.pipeline.budgetOf(target.userId).count, this.consecLimit)) {
        failedAttachments.push({ src: attachment.src, reason: "budget" });
        continue;
      }
      const r = await this.sendFile(
        target,
        {
          kind: resolved.kind === "video" ? "video" : "file",
          name: resolved.fileName,
          data: resolved.data,
        },
        opts,
      );
      receipts.push(r);
      if (r.ok) mediaCount += 1;
      else failedAttachments.push({ src: attachment.src, reason: "send" });
    }
    if (blockedSensitive.length > 0) {
      this.sensitiveAllow.rememberPending?.(target.userId, blockedSensitive);
    }
    const note = [imageFailureNote(failedImgs), attachmentFailureNote(failedAttachments)]
      .filter(Boolean)
      .join("\n\n");
    const sentText = note ? [cleanedText, note].filter(Boolean).join("\n\n") : cleanedText;
    return { sentText, receipts, mediaCount };
  }
}
