/**
 * 假 iLink 服务端的报文夹具。
 *
 * 字段形状不是猜的：来自 2026-12-05 用真实账号抓到的入站 JSON（长轮询 `getupdates` 的原始返回），
 * 见 `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md` §4.1。
 * 服务端行为（游标、`ret=-2`、`errcode=-14`、每回合 10 条上限）同样以那份记录为准；
 * 要改这里的字段或返回值，先核对记录，别凭印象加字段。
 */

/** 一条文本消息里的 `item_list` 元素（`type: 1` = 文本）。 */
export interface InboundTextItem {
  type: 1;
  create_time_ms: number;
  update_time_ms: number;
  is_completed: true;
  msg_id: string;
  button_item_list: [];
  at_bot_username_list: [];
  text_item: { text: string };
}

/** 一条入站消息。实测要点：`message_type` 恒为 1（USER）、`message_state` 恒为 2（FINISH）、`delete_time_ms` 0、`session_id`/`group_id` 空串、`root_id`/`parent_id` 0。 */
export interface InboundMessage {
  seq: number;
  message_id: string;
  from_user_id: string;
  to_user_id: string;
  client_id: string;
  create_time_ms: number;
  update_time_ms: number;
  delete_time_ms: 0;
  session_id: "";
  group_id: "";
  message_type: 1;
  message_state: 2;
  item_list: InboundTextItem[];
  context_token: string;
  root_id: 0;
  parent_id: 0;
}

/** `getupdates` 的返回体。空闲时服务端约 18.25s 返回一次空结果，且**没有** `ret` / `errcode` 字段。 */
export interface GetUpdatesResponse {
  msgs: InboundMessage[];
  sync_buf: string;
  get_updates_buf: string;
}

export interface InboundTextOptions {
  text: string;
  /** 服务端给的序号，实测单调递增（同一账号连续抓包 146 起）。 */
  seq?: number;
  /** 消息 id，19 位十进制字符串。 */
  messageId?: string;
  /** 对方的 wxid（形如 `o9cq…@im.wechat`）。 */
  fromUserId?: string;
  /** 自己的 botId，即 `account.json` 里的 `botId`。 */
  toUserId?: string;
  /** 每条入站消息都会带一个新的 context_token（136 字符左右）。 */
  contextToken?: string;
  /** 毫秒时间戳；`update_time_ms` 比 `create_time_ms` 略晚几十到几百毫秒。 */
  createTimeMs?: number;
}

let nextSeq = 146;

/** 造一条「用户发来一句文本」的入站消息，字段与实测抓包逐项对齐。 */
export function inboundText(options: InboundTextOptions): InboundMessage {
  const seq = options.seq ?? nextSeq++;
  const createTimeMs = options.createTimeMs ?? Date.now();
  const updateTimeMs = createTimeMs + 135;
  const messageId = options.messageId ?? `${7_534_999_676_628_877_448n + BigInt(seq)}`;
  return {
    seq,
    message_id: messageId,
    from_user_id: options.fromUserId ?? "o9cq806CHrepYXr9hzu0znYsQPA8@im.wechat",
    to_user_id: options.toUserId ?? "fake-bot-id",
    client_id: `mmassistant_bypmsg_inbox_mm${messageId}@weclaw843T1796483915150`,
    create_time_ms: createTimeMs,
    update_time_ms: updateTimeMs,
    delete_time_ms: 0,
    session_id: "",
    group_id: "",
    message_type: 1,
    message_state: 2,
    item_list: [
      {
        type: 1,
        create_time_ms: createTimeMs,
        update_time_ms: createTimeMs,
        is_completed: true,
        msg_id: `v1:${18_335_224_105_689_857_514n + BigInt(seq)}`,
        button_item_list: [],
        at_bot_username_list: [],
        text_item: { text: options.text },
      },
    ],
    context_token: options.contextToken ?? `fake-context-token-${seq}`,
    root_id: 0,
    parent_id: 0,
  };
}

/** 空闲长轮询的返回体：没有消息、没有 `ret`，游标原样带回（实测每次空返回都会换一个新游标）。 */
export function emptyUpdates(cursor: string): GetUpdatesResponse {
  return { msgs: [], sync_buf: cursor, get_updates_buf: cursor };
}

/** 有消息的返回体：`sync_buf` 是废弃的兼容字段，实测与 `get_updates_buf` 一起返回。 */
export function updatesWith(messages: InboundMessage[], nextCursor: string): GetUpdatesResponse {
  return { msgs: messages, sync_buf: nextCursor, get_updates_buf: nextCursor };
}
