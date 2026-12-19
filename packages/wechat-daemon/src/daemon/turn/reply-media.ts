import { createLogger } from "@wemind/wechat-ilink-core";

import { resolveAttachment } from "../messaging/attachments.js";
import { canSendMedia } from "../messaging/image-reply.js";
import type { SensitiveAllowStore } from "../messaging/sensitive-allow.js";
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
    if (item.kind === "image") {
      log.warn("pending image rejected (敏感放行只对文件/视频生效):", item.src);
      failed += 1;
      continue;
    }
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
    if (resolved.kind === "image") {
      log.warn("pending image rejected (敏感放行只对文件/视频生效):", item.src);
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
