import type { InboundAttachment, InboundMessage, QuoteRef } from "./contracts.js";
import { lookupQuotedMessage } from "../../history/quote-lookup.js";

export type RawInbound = {
  text: string;
  quote?: QuoteRef;
  attachments?: InboundAttachment[];
  unsupportedTypes?: number[];
  notes?: string[];
  messageId?: string;
  source?: InboundMessage["source"];
  fromTaskId?: number;
  receivedAt?: number;
};

export type InboundDeps = {
  resolveQuote?: (userId: string, messageId: string) => string | undefined;
};

/** 只看一次本地引用索引，之后各层只消费 QuoteRef，不再碰历史存储。 */
export function resolveQuote(
  quote: QuoteRef | undefined,
  userId: string,
  deps: InboundDeps = {},
): QuoteRef | undefined {
  if (!quote) return undefined;
  const out: QuoteRef = { ...quote };
  if (!out.body?.trim() && out.messageId) {
    try {
      const resolve = deps.resolveQuote ?? lookupQuotedMessage;
      out.resolved = resolve(userId, out.messageId)?.trim() || undefined;
    } catch {
      out.resolved = undefined;
    }
  }
  return out;
}

/** 纯函数：把已解析的引用变成 prompt 前缀；查找失败时保留「未缓存」占位。 */
export function formatQuoteRef(quote: QuoteRef | undefined): string {
  if (!quote) return "";
  const body = quote.body?.trim() || quote.resolved?.trim();
  if (body) return `[引用消息] ${body}`;
  if (quote.messageId) return "[引用消息内容未缓存]";
  return "";
}

/** 归一入站包：text 永远只保留用户原话，不拼引用/handoff/风格。 */
export function normalizeInbound(
  raw: RawInbound,
  userId: string,
  deps: InboundDeps = {},
): InboundMessage {
  const msg: InboundMessage = {
    messageId: raw.messageId,
    text: raw.text ?? "",
    source: raw.source ?? "wechat",
    receivedAt: raw.receivedAt ?? Date.now(),
  };
  const quote = resolveQuote(raw.quote, userId, deps);
  if (quote) msg.quote = quote;
  if (raw.attachments?.length) msg.attachments = raw.attachments;
  if (raw.notes?.length) msg.notes = raw.notes;
  if (raw.fromTaskId !== undefined) msg.fromTaskId = raw.fromTaskId;
  return msg;
}

/** 统一附件元数据：brain/worker 共用同一结构，只记描述，不存二进制。 */
export type AttachmentMeta = {
  kind: "image" | "voice" | "file" | "video";
  messageId?: string;
  name?: string;
  bytes?: number;
  mime?: string;
  /** 语音转写文本（微信侧已转写）。 */
  transcript?: string;
  playtimeMs?: number;
};

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".amr": "audio/amr",
  ".silk": "audio/silk",
};

function mimeFromName(name?: string): string | undefined {
  if (!name) return undefined;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  return MIME_BY_EXT[name.slice(dot).toLowerCase()];
}

function voiceMime(encodeType?: number): string {
  switch (encodeType) {
    case 5:
      return "audio/amr";
    case 6:
      return "audio/silk";
    case 7:
      return "audio/mpeg";
    case 8:
      return "audio/ogg";
    default:
      return "audio/voice";
  }
}

/** 入站附件元数据（消息号、文件名、大小、mime、语音转写、类型齐全），brain/worker 共用。 */
export function attachmentMeta(
  list: InboundAttachment[],
  messageId?: string,
): AttachmentMeta[] | undefined {
  if (!list.length) return undefined;
  return list.map((a): AttachmentMeta => {
    if (a.kind === "file") {
      const name = a.item.file_name;
      return {
        kind: "file",
        messageId,
        name,
        bytes: Number(a.item.len) || undefined,
        mime: mimeFromName(name),
      };
    }
    if (a.kind === "voice") {
      const meta: AttachmentMeta = {
        kind: "voice",
        messageId,
        playtimeMs: a.item.playtime,
        mime: voiceMime(a.item.encode_type),
      };
      if (a.item.text?.trim()) meta.transcript = a.item.text.trim();
      return meta;
    }
    if (a.kind === "video") {
      return {
        kind: "video",
        messageId,
        bytes: a.item.video_size,
        mime: "video/mp4",
        playtimeMs:
          a.item.play_length !== undefined ? Math.round(a.item.play_length * 1000) : undefined,
      };
    }
    return {
      kind: "image",
      messageId,
      bytes: a.item.hd_size ?? a.item.mid_size ?? a.item.thumb_size,
      mime: "image/*",
    };
  });
}

export function inboundText(messages: InboundMessage[]): string {
  return messages
    .map((m) => m.text.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function inboundAttachments(messages: InboundMessage[]): InboundAttachment[] {
  return messages.flatMap((m) => m.attachments ?? []);
}

/** 把多条入站消息的用户原话、系统附注、引用拼成 prompt 片段（只在 adapter 里用）。 */
export function buildInboundSections(messages: InboundMessage[]): {
  userText: string;
  injected: string[];
  images: Buffer[];
} {
  const injected: string[] = [];
  const texts: string[] = [];
  for (const m of messages) {
    const quote = formatQuoteRef(m.quote);
    if (quote) injected.push(quote);
    if (m.text.trim()) texts.push(m.text.trim());
    if (m.notes?.length) injected.push(...m.notes);
  }
  return { userText: texts.join("\n"), injected, images: [] };
}
