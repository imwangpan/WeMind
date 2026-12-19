/**
 * 回合内核与统一出站的共享契约（Phase 0）。
 *
 * 这里只放类型：不 import SQLite、SendPipeline、ACP 或任务模块，保证内核依赖方向干净。
 * 允许对 wechat-ilink-core 做 `import type`，因为入站附件/结构化 item 的字段本身属于协议层。
 */
import type {
  FileItem,
  ImageItem,
  MessageItem,
  VideoItem,
  VoiceItem,
} from "@wemind/wechat-ilink-core";

export type InboundAttachment =
  | { kind: "image"; item: ImageItem }
  | { kind: "voice"; item: VoiceItem }
  | { kind: "file"; item: FileItem }
  | { kind: "video"; item: VideoItem };

export type QuoteRef = {
  messageId?: string;
  body?: string;
  resolved?: string;
};

export type InboundSource = "wechat" | "task-control" | "collab" | "mcp" | "system";

export type InboundMessage = {
  messageId?: string;
  /** 用户原话，不含引用前缀/交接/风格提示。 */
  text: string;
  quote?: QuoteRef;
  attachments?: InboundAttachment[];
  notes?: string[];
  source: InboundSource;
  fromTaskId?: number;
  receivedAt: number;
};

export type TurnKind = "brain" | "task";

export type TurnSpec = {
  kind: TurnKind;
  userId: string;
  agent: string;
  inbound: InboundMessage[];
  taskId?: number;
  sessionRef?: string;
  origin?: string;
  model?: string;
  startedAt?: number;
};

export type ReplyMedia = {
  kind: "image" | "file" | "video" | "markdown";
  name?: string;
  path?: string;
  mime?: string;
  size?: number;
  data?: Buffer;
};

export type DeliveryReceiptKind = "text" | "md" | "image" | "file" | "item" | "notice";

export type DeliveryReceipt = {
  ok: boolean;
  messageId?: string;
  kind: DeliveryReceiptKind;
  /** 实际发出的文本；md 时为完整内容。 */
  body?: string;
  media?: ReplyMedia;
  error?: string;
  sentAt: number;
};

export type DeliveryTarget = {
  to: string;
  ctx?: string;
  userId: string;
  /** 回合外通知为 undefined，历史写 NULL。 */
  turnId?: number;
};

export type SendOpts = {
  /** 进度/中间消息用 GENERATING，最终结果用 FINISH。 */
  state?: number;
  fallbackToken?: string;
  runId?: string;
  /** 文本过长转 .md 的阈值覆盖。 */
  mdThreshold?: number;
};

export type PreparedAttachments = {
  attachments: InboundAttachment[];
  notes?: string[];
  images?: Buffer[];
  files?: string[];
};

export type TurnAdapterContext = {
  activeTurnId?: number;
  sendProgress?: (text: string, opts?: SendOpts) => Promise<DeliveryReceipt>;
};

export type TurnProgressEvent =
  | {
      type: "tool";
      at: number;
      phase?: string;
      toolId?: string;
      status?: string;
      kind?: string;
      purpose?: string;
      title?: string;
      detail?: string;
    }
  | {
      type: "answer" | "thinking" | "activity" | "in" | "out" | "retry" | "error";
      at: number;
      text?: string;
    };

export type TurnPrompt = {
  promptText: string;
  injected?: string;
  images?: Buffer[];
  notes?: string[];
};

export type TurnAdapterResult = {
  text: string;
  media?: ReplyMedia[];
  usage?: { used: number; size: number };
  sessionId?: string;
  meta?: Record<string, unknown>;
};

export type TurnOutcomeDraft = {
  text?: string;
  media?: ReplyMedia[];
  error?: string;
};

export type TurnAdapter = {
  buildPrompt(input: {
    spec: TurnSpec;
    inbound: InboundMessage[];
    attachments: PreparedAttachments;
    context: TurnAdapterContext;
  }): Promise<TurnPrompt> | TurnPrompt;
  ask(input: {
    prompt: TurnPrompt;
    onEvent: (ev: TurnProgressEvent) => void;
    signal: AbortSignal;
  }): Promise<TurnAdapterResult>;
  formatOutcome?(result: TurnAdapterResult, spec: TurnSpec): TurnOutcomeDraft;
  steer?(inbound: InboundMessage): Promise<"injected" | "queued" | "rejected">;
  stop?(): Promise<void>;
};

export type TurnPolicy = {
  progress: {
    ackMs?: number;
    secondMs?: number;
    heartbeatMs?: number;
    toolMinMs?: number;
    maxProgressFailures?: number;
  };
  retry: {
    maxAttempts: number;
    shouldRetry(error: unknown, attempt: number): boolean;
  };
  formatError(error: unknown): string;
  longReplyThreshold?: number;
};

export type TurnStatus = "running" | "ok" | "failed" | "stopped" | "interrupted";

export type MessageRefInput = {
  messageId: string;
  direction: "in" | "out";
  turnId?: number | null;
  userId: string;
  body?: string;
  /** 本条消息自己的引用（JSON 结构），由记录器序列化/脱敏。 */
  quote?: QuoteRef;
  media?:
    | string
    | { kind: string; name?: string; path?: string; mime?: string; size?: number }
    | unknown[];
  createdAt: number;
};

export type TurnEvent = TurnProgressEvent;

export type TurnRecordInput = {
  userId: string;
  kind: TurnKind;
  agent: string;
  inputText: string;
  inboundMsgs?: number;
  quote?: QuoteRef;
  attachments?: InboundAttachment[];
  messageId?: string;
  inboundRefs?: MessageRefInput[];
  origin?: string;
  taskId?: number;
  sessionRef?: string;
  model?: string;
  promptText?: string;
  injected?: string;
  startedAt?: number;
};

export type TurnFinalizePatch = {
  status: TurnStatus;
  sessionId?: string;
  sessionRef?: string;
  injected?: string;
  agent?: string;
  model?: string;
  error?: string;
  sentText?: string;
  outMedia?: number;
  usage?: { used: number; size: number };
  attempts?: number;
  endedAt?: number;
};

export type TurnHandleRecord = {
  readonly turnId?: number;
  event(ev: TurnEvent): void;
  recordMessageRef(ref: MessageRefInput): void;
  finalize(patch: TurnFinalizePatch): void;
};

export type HistoryPort = {
  beginTurn(input: TurnRecordInput): TurnHandleRecord;
};

export type TurnDeps = {
  adapter: TurnAdapter;
  policy: TurnPolicy;
  delivery: DeliveryPort;
  history: HistoryPort;
  clock?: { now(): number };
  logger?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
};

export type TurnHandle = {
  turnId?: number;
  recordInbound(msg: InboundMessage): void;
  stop(reason?: string): void;
};

export type TurnOutcome = {
  status: TurnStatus;
  sentText?: string;
  outMedia?: number;
  error?: string;
  usage?: { used: number; size: number };
  sessionId?: string;
  receipts: DeliveryReceipt[];
  meta?: Record<string, unknown>;
};

export type DeliveryPort = {
  sendText(target: DeliveryTarget, text: string, opts?: SendOpts): Promise<DeliveryReceipt>;
  sendMarkdown(target: DeliveryTarget, text: string, opts?: SendOpts): Promise<DeliveryReceipt>;
  sendImage(target: DeliveryTarget, image: Buffer, opts?: SendOpts): Promise<DeliveryReceipt>;
  sendFile(target: DeliveryTarget, file: ReplyMedia, opts?: SendOpts): Promise<DeliveryReceipt>;
  sendItem(
    target: DeliveryTarget,
    item: MessageItem,
    fallbackText?: string,
    opts?: SendOpts,
  ): Promise<DeliveryReceipt>;
  sendReplyMedia(
    target: DeliveryTarget,
    rawText: string,
    opts?: SendOpts,
  ): Promise<{ sentText: string; receipts: DeliveryReceipt[] }>;
  sendNotice(target: DeliveryTarget, text: string, opts?: SendOpts): Promise<DeliveryReceipt>;
};
