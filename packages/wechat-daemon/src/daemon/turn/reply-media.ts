import { createLogger } from "@wemind/wechat-ilink-core";

import {
  attachmentFailureNote,
  extractAttachments,
  isSensitiveFileError,
  resolveAttachment,
  type AttachmentFailure,
} from "../messaging/attachments.js";
import {
  canSendMedia,
  imageFailureNote,
  extractImages,
  resolveImageBytes,
  type ImageFailure,
} from "../messaging/image-reply.js";
import type {
  PendingSensitiveAttachment,
  SensitiveAllowStore,
} from "../messaging/sensitive-allow.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";

const log = createLogger("wechat-daemon");

/** 「允许敏感文件」的补发：把之前被敏感名单拦下的附件重新校验并逐个发出。 */
export async function releasePendingSensitive(
  sends: SendPipeline,
  to: string,
  ctx: string | undefined,
  consecLimit: number,
  sensitiveAllow: SensitiveAllowStore,
): Promise<{ sent: number; failed: number }> {
  const items = sensitiveAllow.takePending(to);
  let sent = 0;
  let failed = 0;
  for (const item of items) {
    let resolved;
    try {
      resolved = resolveAttachment({ src: item.src, kind: item.kind }, undefined, {
        allowSensitive: true,
      });
    } catch (e) {
      log.warn("pending attachment rejected:", item.src, String(e));
      failed += 1;
      continue;
    }
    if (!canSendMedia(sends.budgetOf(to).count, consecLimit)) {
      log.warn("pending attachment skipped (连发额度):", item.src);
      failed += 1;
      continue;
    }
    sends.budgetOf(to).count += 1; // 与普通附件一样占一条连发额度
    if (
      (await sends.sendFileOrdered(to, ctx, resolved.data, resolved.fileName, resolved.kind)).ok
    ) {
      sent += 1;
      log.info(
        `sent pending attachment (${resolved.kind}${resolved.sensitiveBypassed ? "，敏感文件已临时放行" : ""}): ${resolved.fileName} ${resolved.data.length}B <- ${item.src.slice(0, 80)}`,
      );
    } else {
      failed += 1;
      log.warn("send pending attachment failed:", item.src);
    }
  }
  return { sent, failed };
}

/**
 * 把 agent 的最终回复拆成图片/文件/视频，逐个发出，再返回剩余文本。
 * 显式 `[附件]`/`[文件]`/`[视频](绝对路径)` 才认；图片是 markdown `![]()` 或裸 URL。
 */
export async function sendReplyMedia(
  to: string,
  answer: string,
  sends: SendPipeline,
  ctxToken: () => string | undefined,
  consecLimit: number,
  sensitiveAllow: SensitiveAllowStore,
): Promise<{ text: string; mediaCount: number }> {
  // 发图：markdown ![](url/路径) 或裸图片 URL，逐个作为图片消息发出，再发剩余文本
  const { images: replyImages, text: cleaned } = extractImages(answer || "");
  const failedImgs: ImageFailure[] = [];
  let mediaCount = 0;
  for (const im of replyImages) {
    let buf: Buffer;
    try {
      buf = await resolveImageBytes(im.src);
    } catch (e) {
      log.warn("image download failed:", im.src, String(e));
      failedImgs.push({ src: im.src, reason: "download" });
      continue;
    }
    if (!canSendMedia(sends.budgetOf(to).count, consecLimit)) {
      log.warn("image skipped (连发额度留给最终文字):", im.src);
      failedImgs.push({ src: im.src, reason: "budget" });
      continue;
    }
    sends.budgetOf(to).count += 1; // 图片也占一条连发额度
    if ((await sends.sendImageOrdered(to, ctxToken(), buf)).ok) {
      mediaCount += 1;
      log.info(`sent image: ${im.src.slice(0, 80)}`);
    } else {
      log.warn("send image failed:", im.src);
      failedImgs.push({ src: im.src, reason: "send" });
    }
  }

  // 发文件/视频：显式 [附件]/[文件]/[视频](绝对路径)，逐个作为独立媒体消息发出
  const { attachments: replyAttachments, text: cleanedText } = extractAttachments(cleaned);
  const failedAttachments: AttachmentFailure[] = [];
  const blockedSensitive: PendingSensitiveAttachment[] = [];
  for (const attachment of replyAttachments) {
    let resolved;
    try {
      // 「允许敏感文件」窗口内跳过凭证/状态名单；其余闸门（绝对路径/UNC/数据流/大小）照旧。
      resolved = resolveAttachment(attachment, undefined, {
        allowSensitive: sensitiveAllow.active(),
      });
    } catch (e) {
      log.warn("attachment rejected:", attachment.src, String(e));
      if (isSensitiveFileError(e)) {
        // 先拦截、后放行：记进待补发队列，用户回「允许敏感文件」时直接补发，不用让 agent 重发一遍。
        blockedSensitive.push({ src: attachment.src, kind: attachment.kind });
        failedAttachments.push({ src: attachment.src, reason: "sensitive" });
      } else {
        failedAttachments.push({ src: attachment.src, reason: "read" });
      }
      continue;
    }
    if (!canSendMedia(sends.budgetOf(to).count, consecLimit)) {
      log.warn("attachment skipped (连发额度留给最终文字):", attachment.src);
      failedAttachments.push({ src: attachment.src, reason: "budget" });
      continue;
    }
    sends.budgetOf(to).count += 1; // 文件/视频也占一条连发额度
    if (
      (await sends.sendFileOrdered(to, ctxToken(), resolved.data, resolved.fileName, resolved.kind))
        .ok
    ) {
      mediaCount += 1;
      log.info(
        `sent attachment (${resolved.kind}${resolved.sensitiveBypassed ? "，敏感文件已临时放行" : ""}): ${resolved.fileName} ${resolved.data.length}B <- ${attachment.src.slice(0, 80)}`,
      );
    } else {
      log.warn("send attachment failed:", attachment.src);
      failedAttachments.push({ src: attachment.src, reason: "send" });
    }
  }
  if (blockedSensitive.length > 0) {
    const n = sensitiveAllow.rememberPending(to, blockedSensitive);
    log.info(
      `blocked sensitive attachments: ${blockedSensitive.length}（待补发 ${n} 条，回复「允许敏感文件」）`,
    );
  }

  const note = [imageFailureNote(failedImgs), attachmentFailureNote(failedAttachments)]
    .filter(Boolean)
    .join("\n\n");
  const text = note ? [cleanedText, note].filter(Boolean).join("\n\n") : cleanedText;
  return { text, mediaCount };
}
