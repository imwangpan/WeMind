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

/** 入站附件元数据（只记种类/文件名/大小，不存二进制），brain/worker 共用。 */
export function attachmentMeta(
  list: InboundAttachment[],
  messageId?: string,
): unknown[] | undefined {
  if (!list.length) return undefined;
  return list.map((a) => {
    if (a.kind === "file") {
      return {
        kind: "file",
        messageId,
        name: a.item.file_name,
        bytes: Number(a.item.len) || undefined,
      };
    }
    if (a.kind === "voice") return { kind: "voice", messageId, playtimeMs: a.item.playtime };
    if (a.kind === "video") return { kind: "video", messageId, bytes: a.item.video_size };
    return { kind: "image", messageId };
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
