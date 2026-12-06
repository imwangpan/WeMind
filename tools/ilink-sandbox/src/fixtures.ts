/**
 * 假 iLink 服务端的报文夹具。
 *
 * 字段形状不是猜的：来自 2026-12-05 用真实账号抓到的入站 JSON（长轮询 `getupdates` 的原始返回），
 * 见 `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md` §4.1。
 * 服务端行为（游标、`ret=-2`、`errcode=-14`、每回合 10 条上限）同样以那份记录为准；
 * 要改这里的字段或返回值，先核对记录，别凭印象加字段。
 */

/** `item_list` 里每个元素共有的字段（实测：每项都带 message 级时间戳、`is_completed`、`v1:<19 位>` 的 msg_id，以及两个空数组）。 */
export interface InboundItemBase {
  create_time_ms: number;
  update_time_ms: number;
  is_completed: true;
  msg_id: string;
  button_item_list: [];
  at_bot_username_list: [];
  /** 被引用/回复的原消息（实测挂在 item 上，不在 message 上）；形状见 quote 剧本与实测记录。 */
  ref_msg?: InboundRefMessage;
}

/** 引用上下文（proto: RefMessage）；字段名以 `packages/wechat-ilink-core/src/api/types.ts` 的 RefMessage 为准。 */
export interface InboundRefMessage {
  title?: string;
  svr_id?: string;
  message_item?: InboundItem;
  partial_text?: { start: string; end: string };
}

/** 一条文本消息里的 `item_list` 元素（`type: 1` = 文本）。 */
export interface InboundTextItem extends InboundItemBase {
  type: 1;
  text_item: { text: string };
}

/**
 * 图片 item（`type: 2`）。字段来自 2026-12-06 用真实账号抓到的入站报文：
 * `image_item` 带 `aeskey`(32 hex)、`mid_size`/`hd_size`/`thumb_size`/`thumb_height`/`thumb_width`，
 * 以及 `media{encrypt_query_param, aes_key, full_url}`；**没有** `thumb_media`，也没有 `url` 字段。
 * 实测：`mid_size`/`hd_size` 是**明文**字节数（密文比它多出 PKCS7 补齐的 14 字节）。
 */
export interface InboundImageItem extends InboundItemBase {
  type: 2;
  image_item: {
    aeskey: string;
    media: InboundMediaRef;
    mid_size: number;
    hd_size: number;
    thumb_size: number;
    thumb_height: number;
    thumb_width: number;
  };
}

/** 文件 item（`type: 4`）：`len` 是**字符串**形式的明文字节数（实测 `"523"`），`md5` 是明文 MD5。 */
export interface InboundFileItem extends InboundItemBase {
  type: 4;
  file_item: { file_name: string; len: string; md5: string; media: InboundMediaRef };
}

/** 视频 item（`type: 5`）：`video_size` 是密文字节数，`video_md5` 是明文 MD5。 */
export interface InboundVideoItem extends InboundItemBase {
  type: 5;
  video_item: {
    media: InboundMediaRef;
    video_size: number;
    play_length: number;
    video_md5: string;
    thumb_media: InboundMediaRef;
    thumb_size: number;
    thumb_height: number;
    thumb_width: number;
  };
}

/** 语音 item（`type: 3`）：不带 `text` 就是「微信没转写」，daemon 会当附件下载并尝试 SILK→WAV。 */
export interface InboundVoiceItem extends InboundItemBase {
  type: 3;
  voice_item: {
    media: InboundMediaRef;
    encode_type: number;
    playtime: number;
    sample_rate: number;
  };
}

export type InboundItem =
  | InboundTextItem
  | InboundImageItem
  | InboundFileItem
  | InboundVideoItem
  | InboundVoiceItem;

/** CDN 引用（proto: CDNMedia）：`aes_key` 是 base64(hex) 形式，`full_url` 由服务端直接给出。 */
export interface InboundMediaRef {
  encrypt_query_param: string;
  aes_key: string;
  encrypt_type: 1;
  full_url: string;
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
  item_list: InboundItem[];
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
let msgIdSeq = 0;

/** 引用/回复的剧本写法：只给 `title`+`text` 就够（真机也是这两块最常用）。 */
export interface QuoteSpec {
  title?: string;
  text?: string;
  svrId?: string;
}

/** 按 `QuoteSpec` 造一个 `ref_msg`。注意真机上它是挂在 item 上，不在 message 上。 */
export function refMessage(spec: QuoteSpec): InboundRefMessage {
  const ref: InboundRefMessage = {};
  if (spec.title !== undefined) ref.title = spec.title;
  if (spec.svrId !== undefined) ref.svr_id = spec.svrId;
  if (spec.text !== undefined) ref.message_item = textItem({ text: spec.text });
  return ref;
}

/** 造一个文本 item：`msg_id` 用 `v1:<19 位>` 形状，与实测一致。 */
export function textItem(options: {
  text: string;
  msgId?: string;
  createTimeMs?: number;
  refMsg?: InboundRefMessage;
}): InboundTextItem {
  const createTimeMs = options.createTimeMs ?? Date.now();
  return {
    type: 1,
    create_time_ms: createTimeMs,
    update_time_ms: createTimeMs,
    is_completed: true,
    msg_id: options.msgId ?? `v1:${10_000_000_000_000_000_000n + BigInt(++msgIdSeq)}`,
    button_item_list: [],
    at_bot_username_list: [],
    ...(options.refMsg ? { ref_msg: options.refMsg } : {}),
    text_item: { text: options.text },
  };
}

/** 造一条完整入站消息（报文外层字段与实测逐项对齐，`item_list` 由调用方给）。 */
export function inboundMessage(options: {
  items: InboundItem[];
  /** 服务端给的序号，实测单调递增（同一账号连续抓包 146 起）。 */
  seq?: number;
  messageId?: string;
  fromUserId?: string;
  toUserId?: string;
  contextToken?: string;
  createTimeMs?: number;
}): InboundMessage {
  const seq = options.seq ?? nextSeq++;
  const createTimeMs = options.createTimeMs ?? Date.now();
  const messageId = options.messageId ?? `${7_534_999_676_628_877_448n + BigInt(seq)}`;
  return {
    seq,
    message_id: messageId,
    from_user_id: options.fromUserId ?? "o9cq806CHrepYXr9hzu0znYsQPA8@im.wechat",
    to_user_id: options.toUserId ?? "fake-bot-id",
    client_id: `mmassistant_bypmsg_inbox_mm${messageId}@weclaw843T1796483915150`,
    create_time_ms: createTimeMs,
    update_time_ms: createTimeMs + 135,
    delete_time_ms: 0,
    session_id: "",
    group_id: "",
    message_type: 1,
    message_state: 2,
    item_list: options.items,
    context_token: options.contextToken ?? `fake-context-token-${seq}`,
    root_id: 0,
    parent_id: 0,
  };
}

/** 造一条「用户发来一句文本」的入站消息，字段与实测抓包逐项对齐。 */
export function inboundText(options: InboundTextOptions): InboundMessage {
  return inboundMessage({
    items: [textItem({ text: options.text, createTimeMs: options.createTimeMs })],
    seq: options.seq,
    messageId: options.messageId,
    fromUserId: options.fromUserId,
    toUserId: options.toUserId,
    contextToken: options.contextToken,
    createTimeMs: options.createTimeMs,
  });
}

/** 空闲长轮询的返回体：没有消息、没有 `ret`，游标原样带回（实测每次空返回都会换一个新游标）。 */
export function emptyUpdates(cursor: string): GetUpdatesResponse {
  return { msgs: [], sync_buf: cursor, get_updates_buf: cursor };
}

/** 有消息的返回体：`sync_buf` 是废弃的兼容字段，实测与 `get_updates_buf` 一起返回。 */
export function updatesWith(messages: InboundMessage[], nextCursor: string): GetUpdatesResponse {
  return { msgs: messages, sync_buf: nextCursor, get_updates_buf: nextCursor };
}
