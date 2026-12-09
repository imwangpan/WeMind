import { z } from "zod";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

import {
  getUpdates,
  MessageType,
  SESSION_EXPIRED_ERRCODE,
  isSessionPaused,
  pauseSession,
  loadAccount,
  loadState,
  saveState,
  classifyTransportError,
  isAllowed,
  compareMessageIds,
  maxMessageId,
  rememberMessageId,
  ILinkError,
} from "@wemind/wechat-ilink-core";
import { DEFAULT_LONGPOLL_MS, type WeixinMessage } from "@wemind/wechat-ilink-core";

import { sessionExpiredResult } from "./session-result.js";
import { jsonResult, type ToolResult } from "./tool-result.js";

// wait 模式的每轮心跳：与 daemon 同一个缺省值（这里只是内部间隔，总时长由 wait 的 deadline 决定）。
const LONG_POLL_MS = DEFAULT_LONGPOLL_MS;
const POLL_FLOOR_MS = 1000; // wait 模式两次轮询最小间隔，防服务端快速返回空时零间隔请求风暴
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const getMessagesSchema = z.object({
  wait: z
    .boolean()
    .optional()
    .describe(
      "If true, block until at least one new message arrives. May block for a very long time (7 days max). Requires the MCP client to have no tool timeout limit.",
    ),
  timeout: z
    .number()
    .min(1000)
    .max(60000)
    .optional()
    .describe("Long-poll timeout in ms (default: 10000). Ignored when wait=true."),
});

export async function getMessages(
  input: { wait?: boolean; timeout?: number },
  signal?: AbortSignal,
): Promise<ToolResult> {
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

  const pollMs = input.wait ? LONG_POLL_MS : (input.timeout ?? 10000);
  let state = loadState();
  const deadline = input.wait ? Date.now() + 7 * 24 * 3600_000 : 0;
  /** 本轮连续清游标的次数：只给一次立即恢复，第二次就报错，避免把工具卡在热循环里。 */
  let cursorRecoveries = 0;

  while (true) {
    // MCP 客户端取消/断开后，下一轮循环即退出，避免长轮询空转到 7 天 deadline（孤儿长轮询）
    if (signal?.aborted) {
      saveState(state);
      return jsonResult({ message_count: 0, messages: [], cancelled: true });
    }
    if (deadline && Date.now() > deadline) {
      saveState(state);
      return jsonResult({ message_count: 0, messages: [] });
    }

    const polledAt = Date.now();
    let resp: Awaited<ReturnType<typeof getUpdates>>;
    try {
      resp = await getUpdates({
        baseUrl: account.baseUrl,
        token: account.botToken,
        updatesBuf: state.updatesBuf,
        timeoutMs: pollMs,
        signal,
      });
    } catch (e) {
      // 客户端取消：立即返回 cancelled，不把 AbortError 当可重试的网络抖动再睡 2s
      if (signal?.aborted) {
        saveState(state);
        return jsonResult({ message_count: 0, messages: [], cancelled: true });
      }
      // 游标无效(-1)：服务端不认识这个 get_updates_buf，原样重试永远是 -1 → 清空游标重新同步
      // （与 daemon 的 recoverInvalidCursor 同一套自愈，否则一份坏 state 会把这个工具永久卡死）
      if (e instanceof ILinkError && e.kind === "invalid_cursor") {
        cursorRecoveries += 1;
        if (cursorRecoveries > 1) {
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            "服务端连续返回 -1（清空游标后仍无效）：请确认 baseUrl 与账号配置，别把这个工具当重试入口。",
          );
        }
        state.updatesBuf = "";
        saveState(state);
        continue;
      }
      // wait 模式：瞬时网络错误退避重试，不让一次网络抖动终结整个长轮询
      if (input.wait) {
        const cls = classifyTransportError(e);
        if (cls.retryable) {
          await sleep(2000);
          continue;
        }
      }
      throw e;
    }

    if (resp.errcode === SESSION_EXPIRED_ERRCODE) {
      pauseSession(account.botId);
      saveState(state);
      return sessionExpiredResult(account.botId);
    }
    if (resp.errcode) {
      throw new ProtocolError(
        ProtocolErrorCode.InternalError,
        `服务端错误：errcode=${resp.errcode} errmsg=${resp.errmsg ?? "未知"}`,
      );
    }
    cursorRecoveries = 0;

    // 长轮询可能持续很久：处理响应前重新读一次 state，避免拿旧游标过滤、或把别的工具调用
    // 刚写入的 context_token 覆盖掉。下面的 load→改→save 全程同步，同一进程内不会被插入。
    state = loadState();
    if (resp.get_updates_buf) {
      state.updatesBuf = resp.get_updates_buf;
    }

    const incoming =
      resp.msgs?.filter(
        (m) =>
          m.message_type === MessageType.USER &&
          m.message_id &&
          compareMessageIds(m.message_id, state.lastMessageId) > 0,
      ) ?? [];

    // 与 daemon 同一套去重：服务端可能在同一批里重复投递同一个 ID（或重放），只交付一次。
    // 按**所有** incoming 去重（含未授权消息），与游标推进口径一致；环写回 state 持久化。
    const seenBefore = new Set(state.seenMessageIds ?? []);
    const fresh = incoming.filter((m) => {
      const id = String(m.message_id ?? "0");
      if (seenBefore.has(id)) return false;
      seenBefore.add(id);
      state.seenMessageIds = rememberMessageId(state.seenMessageIds ?? [], id);
      return true;
    });

    // 与 daemon 同一套发件人校验：只收登录者（或 allowFrom 白名单里的）消息。平台正常只投登录者，
    // 这道闸防的是发送范围变化 / 同一数据目录被别的入口接到——MCP 客户端拿到非登录者的消息会照做。
    const owner = process.env.WECHAT_OWNER_ID?.trim() || account.userId;
    const newMessages = fresh.filter(
      (m) => !!m.from_user_id && (m.from_user_id === owner || isAllowed(m.from_user_id)),
    );

    if (incoming.length > 0) {
      // 游标按**所有**收到的消息推进，不能只按放行的：否则被过滤的消息会永远停在游标之后，每轮重复判断。
      state.lastMessageId = incoming.reduce(
        (max, m) => maxMessageId(max, m.message_id ?? "0"),
        state.lastMessageId,
      );
      for (const msg of newMessages) {
        const key = `${account.botId}:${msg.from_user_id}`;
        if (msg.context_token) {
          state.contextTokens[key] = msg.context_token;
        }
      }
      saveState(state);
    }

    if (newMessages.length > 0) {
      return jsonResult({
        message_count: newMessages.length,
        messages: newMessages.map(formatMessage),
      });
    }

    if (!input.wait) {
      saveState(state);
      return jsonResult({ message_count: 0, messages: [] });
    }
    // wait 模式继续前：若本轮服务端快速返回（未 hold 满），补足地板间隔，防零间隔请求风暴
    const elapsed = Date.now() - polledAt;
    if (elapsed < POLL_FLOOR_MS) await sleep(POLL_FLOOR_MS - elapsed);
  }
}

function formatMessage(msg: WeixinMessage) {
  const items = msg.item_list ?? [];
  const textParts: string[] = [];

  for (const item of items) {
    switch (item.type) {
      case 1:
        textParts.push(item.text_item?.text ?? "");
        break;
      case 2:
        textParts.push("[Image: not downloaded (MCP cannot fetch media)]");
        break;
      case 3:
        textParts.push(item.voice_item?.text ? `[Voice: ${item.voice_item.text}]` : "[Voice]");
        break;
      case 4:
        textParts.push(
          item.file_item?.file_name
            ? `[File: ${item.file_item.file_name} (not downloaded)]`
            : "[File: not downloaded (MCP cannot fetch media)]",
        );
        break;
      case 5:
        textParts.push("[Video: not downloaded (MCP cannot fetch media)]");
        break;
    }
  }

  let text = textParts.join("\n");

  // ref_msg（引用/回复的原消息）挂在 MessageItem 上，不在 WeixinMessage 上。
  // 原实现读 msg.ref_msg 恒为 undefined，是死代码；这里从消息项中取。
  const refMsg = items.find((item) => item.ref_msg)?.ref_msg;
  if (refMsg) {
    const refItem = refMsg.message_item;
    const refText = refItem?.text_item?.text ?? refMsg.title ?? "";
    text = `[Reply to: ${refText}]\n${text}`;
  }

  return {
    message_id: msg.message_id,
    from_user_id: msg.from_user_id,
    to_user_id: msg.to_user_id,
    type: msg.message_type === 1 ? "received" : "sent",
    text,
    context_token: msg.context_token,
    create_time: msg.create_time_ms ? new Date(msg.create_time_ms).toISOString() : undefined,
  };
}
