/**
 * 假 iLink 服务端：一个本地 HTTP 服务，实现 daemon 真正用到的那几个端点。
 *
 * 行为不是猜的，全部对齐 `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md`：
 * - 空闲长轮询挂起约 18.25s 后返回空结果，返回体里**没有** ret / errcode；
 * - 每次响应都换一个新游标；客户端回传一个没发出过的游标 → `{"ret":-1}`；
 * - Authorization 缺失/不对 → `{"errcode":-14,"errmsg":"session timeout"}`（和「会话过期」同一个返回）；
 * - context_token 认不出、每回合第 11 条起 → `{"ret":-2,"errmsg":"prepare failed"}`（两者一字不差）；
 * - 旧 context_token 仍可用（新消息不会让旧 token 失效），所以这里只记「发过」不记「最新」；
 * - 发送上限按回合重置：一条新入站消息进来就清零。
 *
 * 媒体：假 CDN 就挂在本服务上（`/cdn/upload`、`/cdn/download`），让 daemon 走
 * `WECHAT_CDN_BASE_URL` 指向这里，收发两个方向都不用真 CDN。
 */

import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  inboundMessage,
  refMessage,
  textItem,
  updatesWith,
  type InboundItem,
  type InboundMessage,
  type QuoteSpec,
} from "./fixtures.js";
import {
  buildMediaItem,
  loadMedia,
  mediaRef,
  newMediaKey,
  newQueryParam,
  type SandboxMediaKind,
} from "./media.js";
import { INVALID_CURSOR, PREPARE_FAILED, SESSION_TIMEOUT, TYPING_TICKET } from "./protocol.js";

/** 可注入的故障类型；每一种都对应实测到的一个真实返回。 */
export type FaultKind = "invalid-cursor" | "session-timeout" | "http-500" | "send-limit";

/** 剧本里有 `quote` 就造一个 `ref_msg`；没给就返回 undefined（不发空对象）。 */
function quoteRef(spec: QuoteSpec | undefined): ReturnType<typeof refMessage> | undefined {
  return spec ? refMessage(spec) : undefined;
}

/** 演练台事件：观察器（transcript）就靠这些事件拼时间线。 */
export type SandboxEvent =
  | { kind: "poll"; cursor: string; delivered: number }
  | { kind: "inbound"; text: string; messageId: string; contextToken: string; from: string }
  | { kind: "outbound"; to: string; text: string; itemType: number; messageId: string | null }
  | {
      kind: "rejected";
      reason: "send-limit" | "unknown-token" | "session-timeout" | "invalid-cursor";
    }
  | { kind: "fault"; fault: FaultKind }
  /** 入站媒体：假服务端自己造的一条带附件的消息。 */
  | {
      kind: "media-in";
      mediaKind: SandboxMediaKind;
      fileName: string;
      bytes: number;
      messageId: string;
    }
  /** CDN 下载被请求（daemon 收到媒体后真的来拉了）。 */
  | { kind: "cdn-download"; param: string; bytes: number }
  /** daemon 调 getuploadurl 拿上传地址。 */
  | { kind: "cdn-upload-request"; mediaType: number; rawsize: number }
  /** daemon 真的把密文 POST 上来了。 */
  | { kind: "cdn-upload"; mediaType: number; bytes: number }
  /** 出站媒体：从 sendmessage 的 item 里解析出的图片/文件/视频，附解密校验结果。 */
  | {
      kind: "media-out";
      itemType: number;
      ciphertextBytes: number;
      plaintextBytes: number | null;
      sha256: string | null;
      decryptOk: boolean;
    }
  | { kind: "note"; text: string };

export interface FakeILinkOptions {
  /** daemon 的 botToken（写进 account.json 的那个）。 */
  botToken: string;
  /** daemon 的 botId，会作为入站消息的 to_user_id。 */
  botId: string;
  /** 模拟用户（owner）的 wxid，会作为入站消息的 from_user_id。 */
  ownerId: string;
  /** 空闲长轮询挂起时长；默认取实测的 18.25s。 */
  emptyPollMs?: number;
  /** 每回合发送上限；默认取实测的 10。 */
  sendLimit?: number;
  /** 起始位置：让上一次运行留下的游标仍然有效（否则每次重启都会先吃一个 -1）。 */
  initialPos?: number;
  /** 上一次运行留下的游标原文；它也算「服务端发出过」，重启后 --keep 不会平白吃一个 -1。 */
  initialCursor?: string;
  /** 有长轮询进来时回调（用来判断 daemon 已经起来了，不写进时间线）。 */
  onPollStart?: () => void;
  onEvent?: (event: SandboxEvent) => void;
}

interface PendingMessage {
  pos: number;
  msg: InboundMessage;
}

interface PollWaiter {
  resolve: (msgs: PendingMessage[]) => void;
  timer: NodeJS.Timeout;
}

interface SendMessageBody {
  msg?: {
    to_user_id?: string;
    context_token?: string;
    item_list?: Array<{
      type?: number;
      text_item?: { text?: string };
      image_item?: { media?: { encrypt_query_param?: string } };
      file_item?: { media?: { encrypt_query_param?: string } };
      video_item?: { media?: { encrypt_query_param?: string } };
    }>;
  };
}

/** 一次上传：getuploadurl 记下 key，POST 回来时用它校验密文能解开。 */
interface BlobEntry {
  ciphertext: Buffer;
  aeskeyHex: string;
  sha256: string;
  plaintextBytes: number;
}

const PREFIX = "/ilink/bot/";
const CDN_UPLOAD = "/cdn/upload";
const CDN_DOWNLOAD = "/cdn/download";

export class FakeILinkServer {
  readonly botToken: string;
  readonly botId: string;
  readonly ownerId: string;
  readonly emptyPollMs: number;
  readonly sendLimit: number;

  private readonly onEvent: (event: SandboxEvent) => void;
  private readonly onPollStart: () => void;
  private server: http.Server | null = null;
  private port = 0;
  /** 已投递到的位置；游标就是「位置 + 一次性盐」，盐让每次返回的游标都不重复（实测如此）。 */
  private nextPos = 0;
  private cursorSalt = 0;
  /** 真正发出过的游标（有界）：没见过的 `c1-999` 必须回 -1，和真实服务端一致。 */
  private readonly issuedCursors = new Set<string>();
  private readonly cursorOrder: string[] = [];
  private pending: PendingMessage[] = [];
  private readonly waiters = new Set<PollWaiter>();
  /** 发出过的 context_token（旧的不失效，所以只增不减）。 */
  private readonly issuedTokens = new Set<string>();
  private tokenSeq = 0;
  private msgSeq = 0;
  private polls = 0;
  private outSeq = 0;
  /** 每个用户本回合已发条数；新入站消息清零。 */
  private readonly sendsThisTurn = new Map<string, number>();
  private faults: Array<{ kind: FaultKind; left: number }> = [];
  private stopped = false;
  /** 假 CDN 的内容：`encrypt_query_param` → 密文 + 明文校验信息。 */
  private readonly blobs = new Map<string, BlobEntry>();
  /** 已发出去的上传地址：上传参数 → daemon 声明的 AES key（hex）。 */
  private readonly uploadTickets = new Map<string, { aeskeyHex: string; mediaType: number }>();

  constructor(options: FakeILinkOptions) {
    this.botToken = options.botToken;
    this.botId = options.botId;
    this.ownerId = options.ownerId;
    this.emptyPollMs = options.emptyPollMs ?? 18_250;
    this.sendLimit = options.sendLimit ?? 10;
    this.nextPos = options.initialPos ?? 0;
    if (options.initialCursor) this.rememberCursor(options.initialCursor);
    this.onEvent = options.onEvent ?? (() => {});
    this.onPollStart = options.onPollStart ?? (() => {});
  }

  /** daemon 要写的 baseUrl；客户端会拼成 `<baseUrl>/ilink/bot/<endpoint>`。 */
  get baseUrl(): string {
    if (!this.port) throw new Error("FakeILinkServer 还没 start()，拿不到 baseUrl");
    return `http://127.0.0.1:${this.port}/`;
  }

  /** 假 CDN 的根：daemon 通过 `WECHAT_CDN_BASE_URL` 指过来，拼成 `/cdn/download`、`/cdn/upload`。 */
  get cdnBaseUrl(): string {
    return `${this.baseUrl}cdn`;
  }

  async start(): Promise<void> {
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        this.port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve([]);
    }
    this.waiters.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    // 长轮询可能还挂着：closeAllConnections 让 listen 的 socket 立刻释放，否则 close 会一直等。
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** 注入一条「用户发来一句文本」的入站消息，并把它立刻投给正在挂起的轮询。 */
  pushInbound(
    text: string,
    options: { from?: string; createTimeMs?: number; quote?: QuoteSpec } = {},
  ): InboundMessage {
    return this.enqueue(
      [textItem({ text, createTimeMs: options.createTimeMs, refMsg: quoteRef(options.quote) })],
      {
        from: options.from,
        label: text,
        createTimeMs: options.createTimeMs,
      },
    );
  }

  /** 注入一条「用户发来媒体」的入站消息（图片/文件/视频/语音），可带一句正文与引用。 */
  pushMedia(
    kind: SandboxMediaKind,
    options: { file?: string; text?: string; from?: string; quote?: QuoteSpec } = {},
  ): InboundMessage {
    const media = loadMedia(kind, options.file);
    const aeskeyHex = newMediaKey();
    const param = newQueryParam();
    const ciphertext = this.encrypt(media.bytes, aeskeyHex);
    this.blobs.set(param, {
      ciphertext,
      aeskeyHex,
      sha256: createHash("sha256").update(media.bytes).digest("hex"),
      plaintextBytes: media.bytes.length,
    });
    const createTimeMs = Date.now();
    const item = buildMediaItem({
      kind,
      media,
      ref: mediaRef(
        `${this.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(param)}`,
        param,
        aeskeyHex,
      ),
      aeskeyHex,
      ciphertextSize: ciphertext.length,
      base: {
        msg_id: `v1:${10_000_000_000_000_000_000n + BigInt(++this.msgSeq)}`,
        create_time_ms: createTimeMs,
        update_time_ms: createTimeMs,
      },
    });
    const items: InboundItem[] = options.text
      ? [textItem({ text: options.text, createTimeMs }), item]
      : [item];
    const ref = quoteRef(options.quote);
    const first = items[0];
    if (ref && first) first.ref_msg = ref;
    const label = options.text
      ? `${options.text} [${kind}: ${media.fileName}]`
      : `[${kind}: ${media.fileName}]`;
    const message = this.enqueue(items, { from: options.from, label, createTimeMs });
    this.onEvent({
      kind: "media-in",
      mediaKind: kind,
      fileName: media.fileName,
      bytes: media.bytes.length,
      messageId: message.message_id,
    });
    return message;
  }

  /** 把一条消息放进待投递队列，并唤醒挂着的长轮询。 */
  private enqueue(
    items: InboundItem[],
    options: { from?: string; label: string; createTimeMs?: number },
  ): InboundMessage {
    const from = options.from ?? this.ownerId;
    const contextToken = `sandbox-ctx-${++this.tokenSeq}`;
    this.issuedTokens.add(contextToken);
    const msg = inboundMessage({
      items,
      // 消息 id 必须「跨进程唯一 + 单调递增」：daemon 会把见过的 id 存进 state.seenMessageIds，
      // 并且用 compareMessageIds 只收比 state.lastMessageId 更大的 id——比它小的会被当成旧消息静默丢掉。
      // 所以基准取 8e18：高于真实服务端当前的 id（~7.5e18）与上一次演练台留下的值，又不超 uint64。
      messageId: String(8_000_000_000_000_000_000n + BigInt(Date.now()) + BigInt(++this.msgSeq)),
      fromUserId: from,
      toUserId: this.botId,
      contextToken,
      createTimeMs: options.createTimeMs,
    });
    this.pending.push({ pos: ++this.nextPos, msg });
    // 新回合：发送上限清零（实测「新消息一进来立刻恢复发送」）。
    this.sendsThisTurn.delete(from);
    this.onEvent({
      kind: "inbound",
      text: options.label,
      messageId: msg.message_id,
      contextToken,
      from,
    });
    this.wakeWaiters();
    return msg;
  }

  /** 排一个故障；`times` 为生效次数（不传=1，传 Infinity=一直生效，直到 clearFaults）。 */
  addFault(kind: FaultKind, times = 1): void {
    this.faults.push({ kind, left: times });
  }

  clearFaults(): void {
    this.faults = [];
  }

  /** 当前是否还有没投递的消息（调试用）。 */
  /** 已收到的长轮询请求数（含正在挂起的）。用来判断「新拉起的 daemon 已经接上了」。 */
  get pollCount(): number {
    return this.polls;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  private cursorFor(pos: number): string {
    const cursor = `c${pos}-${++this.cursorSalt}`;
    this.rememberCursor(cursor);
    return cursor;
  }

  /** 记一个发出去的游标；只留最近 2000 个，够跑完任何一条剧本。 */
  private rememberCursor(cursor: string): void {
    if (this.issuedCursors.has(cursor)) return;
    this.issuedCursors.add(cursor);
    this.cursorOrder.push(cursor);
    while (this.cursorOrder.length > 2000) {
      const oldest = this.cursorOrder.shift();
      if (oldest) this.issuedCursors.delete(oldest);
    }
  }

  /** 游标合法 ⇔ 形如 `c<pos>-<salt>`、盐是本服务真的发过的，且 pos 没超过已入站的消息数。空串是「首次拉取」，合法。 */
  private parseCursor(raw: string | undefined): number | null {
    if (!raw) return 0;
    const m = /^c(\d+)-(\d+)$/.exec(raw);
    if (!m) return null;
    if (!this.issuedCursors.has(raw)) return null;
    const pos = Number(m[1]);
    return pos <= this.nextPos ? pos : null;
  }

  private takeFault(endpoint: string): FaultKind | null {
    for (let i = 0; i < this.faults.length; i++) {
      const fault = this.faults[i];
      const applies =
        fault.kind === "invalid-cursor"
          ? endpoint === "getupdates"
          : fault.kind === "send-limit"
            ? endpoint === "sendmessage"
            : true;
      if (!applies) continue;
      fault.left -= 1;
      if (fault.left <= 0) this.faults.splice(i, 1);
      this.onEvent({ kind: "fault", fault: fault.kind });
      return fault.kind;
    }
    return null;
  }

  private wakeWaiters(): void {
    if (this.pending.length === 0 || this.waiters.size === 0) return;
    const msgs = this.takePending();
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(msgs);
    }
    this.waiters.clear();
  }

  private takePending(): PendingMessage[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  private authorized(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.botToken}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.stopped) return;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // CDN 走单独路由：它的请求不带 Authorization，而且上传是二进制，不能按字符串读。
    if (url.pathname === CDN_DOWNLOAD) return this.handleCdnDownload(res, url);
    if (url.pathname === CDN_UPLOAD) {
      await this.handleCdnUpload(req, res, url);
      return;
    }
    const endpoint = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : "";
    let raw = "";
    try {
      for await (const chunk of req) raw += String(chunk);
    } catch {
      raw = "";
    }
    // 缺 Authorization 一律 -14（实测：和「会话过期」同一个返回，客户端分不出）。
    if (!this.authorized(req)) {
      this.onEvent({ kind: "rejected", reason: "session-timeout" });
      this.json(res, 200, SESSION_TIMEOUT);
      return;
    }
    const fault = this.takeFault(endpoint);
    if (fault === "session-timeout") {
      this.onEvent({ kind: "rejected", reason: "session-timeout" });
      this.json(res, 200, SESSION_TIMEOUT);
      return;
    }
    if (fault === "http-500") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("sandbox injected failure");
      return;
    }
    switch (endpoint) {
      case "getupdates":
        await this.handleGetUpdates(res, raw, fault);
        return;
      case "sendmessage":
        this.handleSendMessage(res, raw, fault);
        return;
      case "getconfig":
        this.json(res, 200, { typing_ticket: TYPING_TICKET });
        return;
      case "sendtyping":
        this.json(res, 200, {});
        return;
      case "msg/notifystart":
      case "msg/notifystop":
        this.json(res, 200, {});
        return;
      case "getuploadurl":
        this.handleGetUploadUrl(res, raw);
        return;
      default:
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end(`sandbox: unknown endpoint ${endpoint}`);
    }
  }

  /** 收 daemon 的上传：记下 key 与密文，回一个 `x-encrypted-param` 当下载参数。 */
  private async handleCdnUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    } catch {
      chunks.length = 0;
    }
    const ciphertext = Buffer.concat(chunks);
    const ticket = url.searchParams.get("encrypted_query_param") ?? "";
    const known = this.uploadTickets.get(ticket);
    if (!known) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("sandbox: unknown upload ticket");
      return;
    }
    const param = newQueryParam();
    let plaintext: Buffer | null = null;
    try {
      plaintext = this.decrypt(ciphertext, known.aeskeyHex);
    } catch {
      plaintext = null;
    }
    this.blobs.set(param, {
      ciphertext,
      aeskeyHex: known.aeskeyHex,
      sha256: plaintext ? createHash("sha256").update(plaintext).digest("hex") : "",
      plaintextBytes: plaintext?.length ?? -1,
    });
    this.onEvent({ kind: "cdn-upload", mediaType: known.mediaType, bytes: ciphertext.length });
    res.writeHead(200, { "x-encrypted-param": param, "Content-Length": "0" });
    res.end();
  }

  /** 发下载：按 `encrypted_query_param` 取密文原样返回（客户端自己解密）。 */
  private handleCdnDownload(res: http.ServerResponse, url: URL): void {
    const param = url.searchParams.get("encrypted_query_param") ?? "";
    const blob = this.blobs.get(param);
    if (!blob) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("sandbox: unknown media");
      return;
    }
    this.onEvent({ kind: "cdn-download", param, bytes: blob.ciphertext.length });
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(blob.ciphertext.length),
    });
    res.end(blob.ciphertext);
  }

  private handleGetUploadUrl(res: http.ServerResponse, raw: string): void {
    const body = parseJson(raw) as {
      aeskey?: string;
      media_type?: number;
      rawsize?: number;
    } | null;
    const ticket = newQueryParam();
    const aeskeyHex = body?.aeskey ?? "";
    const mediaType = body?.media_type ?? 0;
    if (!/^[0-9a-fA-F]{32}$/.test(aeskeyHex)) {
      this.onEvent({ kind: "note", text: `getuploadurl 的 aeskey 不合法：${aeskeyHex}` });
      this.json(res, 200, PREPARE_FAILED);
      return;
    }
    this.uploadTickets.set(ticket, { aeskeyHex, mediaType });
    this.onEvent({ kind: "cdn-upload-request", mediaType, rawsize: body?.rawsize ?? -1 });
    this.json(res, 200, {
      upload_full_url: `${this.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(ticket)}`,
    });
  }

  private encrypt(plaintext: Buffer, aeskeyHex: string): Buffer {
    const c = createCipheriv("aes-128-ecb", Buffer.from(aeskeyHex, "hex"), null);
    return Buffer.concat([c.update(plaintext), c.final()]);
  }

  private decrypt(ciphertext: Buffer, aeskeyHex: string): Buffer {
    const d = createDecipheriv("aes-128-ecb", Buffer.from(aeskeyHex, "hex"), null);
    return Buffer.concat([d.update(ciphertext), d.final()]);
  }

  private async handleGetUpdates(
    res: http.ServerResponse,
    raw: string,
    fault: FaultKind | null,
  ): Promise<void> {
    this.polls += 1;
    this.onPollStart();
    const body = parseJson(raw) as { get_updates_buf?: string } | null;
    const cursor = body?.get_updates_buf ?? "";
    const pos = this.parseCursor(cursor);
    if (fault === "invalid-cursor" || pos === null) {
      this.onEvent({ kind: "rejected", reason: "invalid-cursor" });
      this.json(res, 200, INVALID_CURSOR);
      return;
    }
    if (this.pending.length > 0) {
      this.respondUpdates(res, this.takePending());
      return;
    }
    // 挂起等消息；到点就回空结果（实测：空返回没有 ret/errcode，且带一个新游标）。
    await new Promise<void>((resolve) => {
      let settled = false;
      let waiter: PollWaiter | null = null;
      const finish = (msgs: PendingMessage[]): void => {
        if (settled) return;
        settled = true;
        // 立即从 waiters 摘掉并清定时器：定时器到点返回空结果时，不能等 res.close 才删。
        if (waiter) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
        }
        this.respondUpdates(res, msgs);
        resolve();
      };
      waiter = {
        resolve: finish,
        timer: setTimeout(() => finish([]), this.emptyPollMs),
      };
      this.waiters.add(waiter);
      res.on("close", () => {
        clearTimeout(waiter!.timer);
        this.waiters.delete(waiter!);
        settled = true;
        resolve();
      });
    });
  }

  private respondUpdates(res: http.ServerResponse, msgs: PendingMessage[]): void {
    const cursor = this.cursorFor(this.nextPos);
    this.onEvent({ kind: "poll", cursor, delivered: msgs.length });
    this.json(
      res,
      200,
      updatesWith(
        msgs.map((m) => m.msg),
        cursor,
      ),
    );
  }

  private handleSendMessage(res: http.ServerResponse, raw: string, fault: FaultKind | null): void {
    const body = parseJson(raw) as SendMessageBody | null;
    const to = body?.msg?.to_user_id ?? "";
    const token = body?.msg?.context_token ?? "";
    if (fault === "send-limit") {
      this.onEvent({ kind: "rejected", reason: "send-limit" });
      this.json(res, 200, PREPARE_FAILED);
      return;
    }
    // 认不出的 token 与「超限」返回一字不差，这里也照做。
    if (!this.issuedTokens.has(token)) {
      this.onEvent({ kind: "rejected", reason: "unknown-token" });
      this.json(res, 200, PREPARE_FAILED);
      return;
    }
    const used = this.sendsThisTurn.get(to) ?? 0;
    if (used >= this.sendLimit) {
      this.onEvent({ kind: "rejected", reason: "send-limit" });
      this.json(res, 200, PREPARE_FAILED);
      return;
    }
    this.sendsThisTurn.set(to, used + 1);
    const messageId = String(1_796_483_916_000n + BigInt(++this.outSeq));
    for (const item of body?.msg?.item_list ?? []) {
      if (item.type === 1) {
        this.onEvent({
          kind: "outbound",
          to,
          text: item.text_item?.text ?? "",
          itemType: 1,
          messageId,
        });
        continue;
      }
      const media = item.image_item?.media ?? item.file_item?.media ?? item.video_item?.media;
      const decl = (media as { aes_key?: string } | undefined)?.aes_key;
      const blob = media?.encrypt_query_param
        ? this.blobs.get(media.encrypt_query_param)
        : undefined;
      let plaintext: Buffer | null = null;
      try {
        const keyHex = decl ? Buffer.from(decl, "base64").toString("ascii") : blob?.aeskeyHex;
        if (blob && keyHex && /^[0-9a-fA-F]{32}$/.test(keyHex))
          plaintext = this.decrypt(blob.ciphertext, keyHex);
      } catch {
        plaintext = null;
      }
      this.onEvent({
        kind: "media-out",
        itemType: item.type ?? 0,
        ciphertextBytes: blob?.ciphertext.length ?? 0,
        plaintextBytes: plaintext?.length ?? null,
        sha256: plaintext ? createHash("sha256").update(plaintext).digest("hex") : null,
        decryptOk: plaintext !== null,
      });
    }
    this.json(res, 200, { message_id: messageId });
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(text)),
    });
    res.end(text);
  }
}

function parseJson(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
