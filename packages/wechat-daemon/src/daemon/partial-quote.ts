import crypto from "node:crypto";

import type { PartialText } from "@wemind/wechat-ilink-core";

/**
 * 引用片段解析：服务端只给 partial_text（首尾文字 + 索引 + 可选的原文 md5）时，从完整原文里切出被引用的那一段。
 *
 * 索引语义在协议里有两种观察到的解释（全局 vs 相对 start 之后），所以两种都试；
 * 有 quotemd5 时用哈希消歧，没有时按官方新版 payload 示例口径取「全局」。
 */
export type PartialQuoteResult = {
  resolved: string | null;
  /** 没切出来（索引对不上或 md5 不匹配）：调用方应退回「有全文但定位不到片段」的处理。 */
  fallback: boolean;
};

function nthIndexOf(text: string, value: string, occurrence: number, fromIndex = 0): number {
  if (
    !value ||
    !Number.isInteger(occurrence) ||
    occurrence < 0 ||
    !Number.isInteger(fromIndex) ||
    fromIndex < 0 ||
    fromIndex > text.length
  )
    return -1;
  let position = fromIndex;
  for (let current = 0; current <= occurrence; current++) {
    position = text.indexOf(value, position);
    if (position < 0) return -1;
    if (current < occurrence) position += value.length;
  }
  return position;
}

function hashQuote(text: string): string {
  // 使用 MD5 是为了与 ilink 服务端的 quotemd5 字段保持一致（协议兼容性）。
  // 仅用于内容匹配，不涉及安全加密。
  return crypto.createHash("md5").update(text, "utf8").digest("hex");
}

function candidate(
  fullText: string,
  partial: PartialText,
  endSearchMode: "global" | "relative",
): string | null {
  const start = nthIndexOf(fullText, partial.start, partial.startindex);
  if (start < 0) return null;
  const end =
    endSearchMode === "global"
      ? nthIndexOf(fullText, partial.end, partial.endindex)
      : nthIndexOf(fullText, partial.end, partial.endindex, start + partial.start.length);
  if (end < start || end > fullText.length) return null;
  const slice = fullText.slice(start, end + partial.end.length);
  if (slice.length === 0) return null;
  return slice;
}

export function resolvePartialQuote(fullText: string, partial: PartialText): PartialQuoteResult {
  if (!fullText || !partial.start || !partial.end) {
    return { resolved: null, fallback: true };
  }
  const candidates = [
    candidate(fullText, partial, "global"),
    candidate(fullText, partial, "relative"),
  ].filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);

  if (!partial.quotemd5) {
    return candidates[0]
      ? { resolved: candidates[0], fallback: false }
      : { resolved: null, fallback: true };
  }
  const expected = partial.quotemd5.toLowerCase();
  const resolved = candidates.find((value) => hashQuote(value) === expected) ?? null;
  return { resolved, fallback: resolved === null };
}
