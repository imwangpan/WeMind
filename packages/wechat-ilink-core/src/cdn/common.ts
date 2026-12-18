import { createDecipheriv } from "node:crypto";

/**
 * CDN 下载/解密共用的底层原语。
 *
 * 放在独立模块是为了让 `media.ts`（通用下载）和 `image.ts`（发图/图片封装）都能引用，
 * 避免两边互相 import 形成循环依赖。对外仍由 `image.ts` re-export，保持公共导出不变。
 */

export const CDN_BASE_URL =
  process.env.WECHAT_CDN_BASE_URL?.trim() || "https://novac2c.cdn.weixin.qq.com/c2c";

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const d = createDecipheriv("aes-128-ecb", key, null); // PKCS7 默认
  return Buffer.concat([d.update(ciphertext), d.final()]);
}

export type ReadBodyLimitOptions = {
  /** 报错前缀（如 "image"）；不传时保持通用的「响应体过大」。 */
  label?: string;
  /** 报错里的对象名（如 "图片"）；不传时默认 "媒体"。 */
  sizeLabel?: string;
};

/**
 * 读响应体，超过上限立刻取消——不把超大响应整个读进内存。
 * `content-length` 只是提示（可能缺失/撒谎），真正的闸在这里。
 */
export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  opts: ReadBodyLimitOptions = {},
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const subject = opts.sizeLabel ?? (opts.label ? "媒体" : "响应体");
        throw new Error(
          opts.label ? `${opts.label}: CDN ${subject}过大 ${total}` : `${subject}过大 ${total}`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
