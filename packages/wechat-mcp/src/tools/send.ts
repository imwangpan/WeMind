import { z } from "zod";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

import {
  sendMessage,
  generateId,
  loadAccount,
  loadState,
  MessageItemType,
  MessageState,
  MessageType,
  isSessionPaused,
  pauseSession,
  SESSION_EXPIRED_ERRCODE,
  ILinkError,
} from "@wemind/wechat-ilink-core";
import type { SendMessageReq } from "@wemind/wechat-ilink-core";

import { sessionExpiredResult } from "./session-result.js";
import { jsonResult, type ToolResult } from "./tool-result.js";

export const sendTextMessageSchema = z.object({
  to: z.string().min(1).describe("The WeChat user ID to send the message to."),
  text: z.string().min(1).describe("The text message to send."),
  state: z
    .enum(["finish", "generating"])
    .optional()
    .describe(
      "Use 'generating' for interim/progress messages and 'finish' (default) for your final reply. Each call is a separate WeChat message.",
    ),
});

export async function sendTextMessage(input: {
  to: string;
  text: string;
  state?: "finish" | "generating";
}): Promise<ToolResult> {
  const account = loadAccount();
  if (!account?.botToken) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "尚未登录，请先调用 login_qrcode 完成登录。",
    );
  }
  if (isSessionPaused(account.botId)) {
    return sessionExpiredResult(account.botId);
  }

  const state = loadState();
  const contextToken = state.contextTokens[`${account.botId}:${input.to}`];
  if (!contextToken) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `与用户 ${input.to} 之间没有会话记录。iLink 机器人不能主动发起对话，需要先收到该用户的消息。`,
    );
  }

  const req: SendMessageReq = {
    msg: {
      from_user_id: "",
      to_user_id: input.to,
      client_id: generateId("wemind/wechat-mcp"),
      message_type: MessageType.BOT,
      message_state: input.state === "generating" ? MessageState.GENERATING : MessageState.FINISH,
      item_list: [{ type: MessageItemType.TEXT, text_item: { text: input.text } }],
      context_token: contextToken,
    },
  };

  const send = (token: string) =>
    sendMessage({
      baseUrl: account.baseUrl,
      token: account.botToken,
      // 每次新建 body：不能改同一个 req 对象，重试时两次调用会看到同一个 token
      body: { ...req, msg: { ...req.msg!, context_token: token } },
    });
  try {
    await send(contextToken);
  } catch (e) {
    if (e instanceof ILinkError && e.code === SESSION_EXPIRED_ERRCODE) {
      pauseSession(account.botId);
      return sessionExpiredResult(account.botId);
    }
    // ret=-2 实测只有两种原因：连续发送超限（每回合第 11 条起）、context_token 认不出。
    // 超限不会随时间恢复（等 5 分钟仍拒），所以不原地退避；唯一有意义的动作是重新读 state——
    // 别的进程（daemon）可能已经把该用户的 token 刷新了。
    if (!(e instanceof ILinkError) || e.kind !== "param_error") throw e;
    const fresh = loadState().contextTokens[`${account.botId}:${input.to}`];
    if (!fresh || fresh === contextToken) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `发送被服务端拒绝（ret=-2：连续发送超限或 context_token 失效）。服务端对同一对话约每回合限 10 条，等时间不会恢复——让对方再发一条消息（开新回合）后再发。`,
      );
    }
    try {
      await send(fresh);
    } catch (e2) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `发送被服务端拒绝（ret=-2）。换成更新的 context_token 重试仍失败：${e2 instanceof Error ? e2.message : String(e2)}。让对方再发一条消息（开新回合）后再发。`,
      );
    }
  }

  return jsonResult({
    status: "sent",
    message: "消息已发送。",
    to: input.to,
    text: input.text,
    client_id: req.msg?.client_id,
  });
}
