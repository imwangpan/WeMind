import {
  classifyTransportError,
  generateId,
  ILinkError,
  MessageItemType,
  MessageState,
  MessageType,
  pauseSession,
  sendFile,
  sendImage,
  sendItem as sendMessageItem,
  sendMessage,
  sendTyping,
  type AccountData,
  type SendMessageReq,
} from "@wemind/wechat-ilink-core";

import { createLogger } from "@wemind/wechat-ilink-core";
import { buildMdReply } from "../messaging/md-reply.js";
import { SendPipeline } from "../messaging/send-pipeline.js";
import { sanitizeWechatMarkdown } from "../messaging/wechat-markdown.js";
import type { PendingPushes } from "../messaging/pending-push.js";
import { bindLogger } from "../../shared/io/leveled-log.js";
import type { TypingTicketStore } from "../messaging/typing-ticket.js";

const log = createLogger("wechat-daemon");
const leveledLog = bindLogger(log);

export async function setTyping(
  typingTickets: TypingTicketStore,
  account: AccountData,
  to: string,
  ctx: string | undefined,
  status: 1 | 2,
): Promise<void> {
  if (!ctx) return;
  try {
    const ticket = await typingTickets.ticket(account, to, ctx);
    if (!ticket) return;
    await sendTyping({
      baseUrl: account.baseUrl,
      token: account.botToken,
      body: { ilink_user_id: to, typing_ticket: ticket, status },
    });
  } catch (e) {
    // typing 是体验增强（best-effort 不阻断），但失败要留痕：区分「偶发网络失败」与「ticket 拿不到」
    log.warn(`setTyping(${status}) failed:`, String(e));
  }
}

export async function reply(
  account: AccountData,
  to: string,
  ctx: string | undefined,
  text: string,
  state: number = MessageState.FINISH,
  fallbackToken?: string,
  runId?: string,
): Promise<string | undefined> {
  const outboundText = sanitizeWechatMarkdown(text);
  const send = async (token: string | undefined) => {
    const req: SendMessageReq = {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: generateId("wemind/wechat-daemon"),
        message_type: MessageType.BOT,
        message_state: state,
        item_list: [{ type: MessageItemType.TEXT, text_item: { text: outboundText } }],
        context_token: token,
        // 同一回合的所有外发消息共用 run_id，客户端据此把进度/工具 item 归到当前回复（官方 2.4.10 行为）。
        run_id: runId,
      },
    };
    const resp = await sendMessage({
      baseUrl: account.baseUrl,
      token: account.botToken,
      body: req,
    });
    return resp.message_id;
  };
  try {
    const msgId = await send(ctx);
    return msgId;
  } catch (e) {
    // ret=-2 实测只有两种原因：连续发送超限（每回合第 11 条起），或 context_token 完全不认识。
    // 超限**不会随时间恢复**（等 5 分钟仍是 -2），原地退避重试必然再失败一次，只白白多占一个名额。
    // 所以只在「手里确实有另一个 token」时重试一次；没有就抛给上层（send-pipeline 会挂起到对方下一条消息）。
    if (e instanceof ILinkError && e.kind === "param_error") {
      const alt = fallbackToken && fallbackToken !== ctx ? fallbackToken : undefined;
      if (!alt) {
        log.warn("send -2（超限或 token 失效）→ 没有更新的 token 可换，不重试");
        throw e;
      }
      log.warn("send -2 → 换用最新缓存的 token 重试一次");
      return send(alt);
    }
    // 传输层错误（网络抖动 fetch failed/ECONNRESET/超时等）：可重试类退避 1.5s 后重试一次
    if (!(e instanceof ILinkError)) {
      const t = classifyTransportError(e);
      if (t.retryable) {
        log.warn(`send 传输错误(${t.kind}) → 退避 1.5s 后重试`);
        await new Promise((r) => setTimeout(r, 1500));
        return send(ctx);
      }
    }
    throw e;
  }
}

/** 统一的发送错误处理：按错误类型分类记录；会话过期则暂停账号。 */
export function handleSendError(e: unknown, account: AccountData): void {
  if (e instanceof ILinkError) {
    log.warn("send error:", e.message);
    if (e.kind === "session_expired") {
      pauseSession(account.botId);
      log.warn("会话过期(-14) on send → 该账号暂停 1h，待重新登录");
    }
  } else {
    const t = classifyTransportError(e);
    log.warn(`send error(传输/${t.kind}${t.retryable ? ",可重试" : ""}):`, t.message);
  }
}

/** -2（param_error）：既可能是限流、也可能是 token 还是旧的——两者都值得「等该用户下一条消息再试」。 */
export const isParamError = (e: unknown): boolean =>
  e instanceof ILinkError && e.kind === "param_error";

export type TurnReplyConfig = {
  minGapMs: number;
  consecLimit: number;
  getRunId: () => string | undefined;
  /** 挂起队列（daemon 传落盘版；不传就是纯内存，测试用）。 */
  pending?: PendingPushes;
  /** 补发成功后把该条从落盘清单里抹掉。 */
  pendingDrop?: (to: string, text: string) => void;
  /** 让位/挂起补发成功后的 out ref 登记。 */
  onInternalSent?: (info: {
    to: string;
    text: string;
    messageId?: string;
    turnId?: number;
  }) => void;
};

/**
 * 外发管线（串行链、最小间隔、连发预算、旧 token 挂起/补发、任务推送让位）都在 `send-pipeline.ts`，
 * 这里只把它接到本账号的真实发送函数上。
 */
export function createSendPipeline(account: AccountData, config: TurnReplyConfig): SendPipeline {
  return new SendPipeline({
    sendText: async (to, ctx, text, state, fallbackToken, runId) => {
      return await reply(account, to, ctx, text, state, fallbackToken, runId);
    },
    sendImage: (to, ctx, image) =>
      sendImage({
        baseUrl: account.baseUrl,
        token: account.botToken,
        to,
        image,
        contextToken: ctx,
      }),
    sendFile: (to, ctx, data, fileName, kind) =>
      sendFile({
        baseUrl: account.baseUrl,
        token: account.botToken,
        to,
        data,
        fileName,
        kind,
        contextToken: ctx,
      }),
    sendItem: (to, ctx, item, state, runId, requireMessageId) =>
      sendMessageItem({
        baseUrl: account.baseUrl,
        token: account.botToken,
        to,
        item,
        contextToken: ctx,
        state,
        runId: runId ?? config.getRunId(),
        requireMessageId,
      }),
    sendFileMd: async (to, ctx, text) => {
      const { fileName, data } = buildMdReply(text);
      const receipt = await sendFile({
        baseUrl: account.baseUrl,
        token: account.botToken,
        to,
        data,
        fileName,
        kind: "file",
        contextToken: ctx,
      });
      log.info(`final as md file: ${fileName} (${text.length} chars)`);
      return receipt;
    },
    onSendError: (e) => handleSendError(e, account),
    isParamError,
    log: leveledLog,
    minGapMs: config.minGapMs,
    consecLimit: config.consecLimit,
    pending: config.pending,
    pendingDrop: config.pendingDrop,
    onInternalSent: config.onInternalSent,
  });
}
