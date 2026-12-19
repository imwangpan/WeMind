import { MessageState, type MediaKind, type MessageItem } from "@wemind/wechat-ilink-core";

import type { HistoryStore } from "../../history/store.js";
import { extractAttachments, resolveAttachment } from "../messaging/attachments.js";
import { extractImages, resolveImageBytes } from "../messaging/image-reply.js";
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

/**
 * 统一出站口：包住 SendPipeline，不改串行链/预算/挂起算法；
 * 入口只返回结构化 DeliveryReceipt，并按 messageId 自动登记引用索引。
 */
export class DeliveryService implements DeliveryPort {
  private readonly pipeline: SendPipeline;
  private readonly refs?: Pick<HistoryStore, "addMessageRef">;
  private readonly now: () => number;

  constructor(deps: DeliveryServiceDeps) {
    this.pipeline = deps.pipeline;
    this.refs = deps.refs;
    this.now = deps.now ?? Date.now;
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

  private record(target: DeliveryTarget, receipt: DeliveryReceipt): void {
    if (!receipt.ok || !receipt.messageId || !this.refs) return;
    try {
      this.refs.addMessageRef(target.turnId ?? null, {
        messageId: receipt.messageId,
        direction: "out",
        userId: target.userId,
        body: receipt.body,
        media: receipt.media,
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
    const res = await this.pipeline.sendOrdered(
      target.to,
      target.ctx,
      text,
      opts.state ?? MessageState.FINISH,
      opts.fallbackToken,
      undefined,
      opts.runId,
    );
    return this.finish(target, res, "text");
  }

  async sendMarkdown(
    target: DeliveryTarget,
    text: string,
    opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    const res = await this.pipeline.sendMdOrdered(
      target.to,
      target.ctx,
      text,
      opts.fallbackToken,
      undefined,
    );
    return this.finish(target, res, "md");
  }

  async sendImage(
    target: DeliveryTarget,
    image: Buffer,
    _opts: SendOpts = {},
  ): Promise<DeliveryReceipt> {
    const res = await this.pipeline.sendImageOrdered(target.to, target.ctx, image);
    return this.finish(target, res, "image", { kind: "image" });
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
      undefined,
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
  ): Promise<{ sentText: string; receipts: DeliveryReceipt[] }> {
    const receipts: DeliveryReceipt[] = [];
    const { images, text: afterImages } = extractImages(rawText || "");
    for (const im of images) {
      try {
        const buf = await resolveImageBytes(im.src);
        receipts.push(await this.sendImage(target, buf, opts));
      } catch {
        /* 下载/解析失败的媒体已在文本里保留原链接，交给后续文本发送 */
      }
    }
    const { attachments, text: sentText } = extractAttachments(afterImages);
    for (const attachment of attachments) {
      try {
        const resolved = resolveAttachment(attachment, undefined);
        receipts.push(
          await this.sendFile(
            target,
            {
              kind: resolved.kind === "video" ? "video" : "file",
              name: resolved.fileName,
              data: resolved.data,
            },
            opts,
          ),
        );
      } catch {
        /* 附件被拒绝时保留原文本（后续 Phase 2 补失败说明） */
      }
    }
    return { sentText, receipts };
  }
}
