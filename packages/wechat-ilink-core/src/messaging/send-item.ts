import { generateId, sendMessage } from "../api/client.js";
import { MessageState, MessageType, type MessageItem, type SendReceipt } from "../api/types.js";

/**
 * 发送单个结构化 item（工具进度 11/12、引用/媒体等）。
 * 官方约束：每次 sendmessage 的 item_list 只放一个 item；工具进度不要和文本混发。
 */
export async function sendItem(params: {
  baseUrl: string;
  token?: string;
  to: string;
  item: MessageItem;
  contextToken?: string;
  state?: number;
  /** 本轮运行 ID（官方 2.4.10）：同一回合的所有外发消息共用，客户端据此把工具 item 归到当前回复。 */
  runId?: string;
  /** 是否需要 message_id；设为 true 时，空响应或 message_id 缺失会抛 EmptyMessageIdError（用于工具进度 item）。 */
  requireMessageId?: boolean;
}): Promise<SendReceipt> {
  const resp = await sendMessage({
    baseUrl: params.baseUrl,
    token: params.token,
    body: {
      msg: {
        from_user_id: "",
        to_user_id: params.to,
        client_id: generateId("item"),
        message_type: MessageType.BOT,
        message_state: params.state ?? MessageState.FINISH,
        item_list: [params.item],
        context_token: params.contextToken,
        run_id: params.runId,
      },
    },
    requireMessageId: params.requireMessageId,
  });
  return { messageId: resp.message_id || undefined };
}
