import type { InboundAttachment, QuoteContext } from "./daemon-routing.js";

/** 等待大脑处理的一条消息；poller 入队，worker 出队。 */
export type QueuedMsg = {
  from: string;
  text: string;
  attachments: InboundAttachment[];
  quote?: QuoteContext;
  unsupportedTypes: number[];
  messageId: string;
  createTimeMs?: number;
  contextToken?: string;
  /** 收件人模式下，这条纯文本消息要交给的任务编号（与待投递队列一起提交）。 */
  toRecipientTaskId?: number;
};
