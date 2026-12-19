import { DATA_DIR } from "@wemind/wechat-ilink-core";

import { openHistoryForRead } from "./query.js";

/**
 * 引用反查：按消息 ID 查本地聊天记录里的原消息（入站原文 / 我们的出站回复）。
 *
 * 每次现开只读句柄（WAL 下与 daemon 写入并发读），查完即关——引用查找是低频事件（只在用户引用时），
 * 为它长期持有一个句柄不值。库不存在/未启用/读失败都返回 undefined，调用方退回原占位文案。
 */
export function lookupQuotedMessage(userId: string, messageId: string): string | undefined {
  if (!userId || !messageId) return undefined;
  let store: ReturnType<typeof openHistoryForRead>;
  try {
    store = openHistoryForRead(DATA_DIR);
    if (!store) return undefined;
    const ref = store.findMessageById(messageId, userId);
    if (!ref) return undefined;
    // 附件消息：正文可能是空的，用媒体描述（旧记录可能是纯文本占位）。
    if (ref.body) return ref.body;
    if (ref.media === undefined || ref.media === null || ref.media === "") return undefined;
    return typeof ref.media === "string" ? ref.media : JSON.stringify(ref.media);
  } catch {
    return undefined;
  } finally {
    try {
      store?.close();
    } catch {
      /* 只读句柄关不掉无妨 */
    }
  }
}
