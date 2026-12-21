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
  /** 实际发送目标（默认同 userId）；任务模式可能与任务归属用户不同。 */
  to?: string;
  /** 本轮使用的 iLink context_token；为空时由 adapter/调用方兜底。 */
  ctxToken?: string;
  /** 本回合唯一运行 ID，用于发送去重/诊断。 */
  runId?: string;
  /** 上下文交接摘要（只在 adapter 拼进 prompt，不进用户原话/入站历史）。 */
  handoff?: { fromAgent: string; text: string };
  fallbackToken?: string;
  /** 当前回合工作目录；用于解析 wemind_attach_file 的相对路径。 */
  cwd?: string;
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
  /** 必须送达（最终答案/任务结果/系统通知）：-2 失败时进持久化挂起队列。 */
  mustDeliver?: boolean;
  /** 发送失败时的额外回调（重试入队等）；mustDeliver 的挂起由 DeliveryService 自己处理。 */
  onError?: (e: unknown) => void;
};

export type PreparedAttachments = {
  attachments: InboundAttachment[];
  notes?: string[];
  images?: Buffer[];
  files?: string[];
};

/**
 * 适配器只拿到进度意图接口（由内核统一过 ProgressService）：
 * 不能再直接拿到裸的出站发送口，也就无法绕过预算/暂停判定。
 */
export type TurnProgressContext = {
  text(text: string, opts?: { countBudget?: boolean; visible?: boolean }): boolean;
  item(
    item: MessageItem,
    fallbackText?: string,
    opts?: { countBudget?: boolean; visible?: boolean },
  ): boolean;
};

export type TurnAdapterContext = {
  activeTurnId?: number;
  progress?: TurnProgressContext;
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
  images?: { data: string; mimeType: string }[];
  notes?: string[];
};

export type TurnAdapterResult = {
  text: string;
  media?: ReplyMedia[];
  usage?: { used: number; size: number };
  sessionId?: string;
  agent?: string;
  status?: TurnStatus;
  meta?: Record<string, unknown>;
};

export type TurnOutcomeDraft = {
  text?: string;
  media?: ReplyMedia[];
  error?: string;
};

export type TurnAdapter = {
  /** brain 的最终文本可能内嵌图片/附件 Markdown，由 DeliveryService 统一解析发送。 */
  replyMode?: "reply-media" | "segments";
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
    /** 进度文案；未设置时用内核默认文案。 */
    ackText?: string;
    secondText?: string;
    heartbeatText?: (elapsedMs: number) => string;
    /** 进度到线时给用户看的暂停提示；不设则静默暂停（任务进度）。 */
    pauseNotice?: string;
  };
  /** 重试前的提示文案；返回 undefined 表示不提示。 */
  retryNotice?: (error: unknown, attempt: number) => string | undefined;
  /** 只按策略判定重试，不改变内核默认 maxAttempts 语义。 */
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
  attachments?: unknown;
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
  /** 用户级进度预算/暂停/熔断；所有进度发送都必须经过它。 */
  progress: import("./progress.js").ProgressPort;
  history: HistoryPort;
  activeTurns?: { register(key: string, handle: TurnHandle): () => void };
  clock?: { now(): number };
  logger?: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
};

export type StagedAttachment = {
  /** 本地 realpath 或规范化 URL，用于同回合去重。 */
  sourceKey: string;
  kind: "image" | "file" | "video";
  name: string;
  size: number;
  data: Buffer;
};

export type StageAttachmentResult =
  | {
      ok: true;
      alreadyStaged: boolean;
      kind: "image" | "file" | "video";
      name: string;
      size: number;
    }
  | { ok: false; code: string; message: string; hint?: string };

export type TurnHandle = {
  turnId?: number;
  /** 当前回合工作目录（用于相对路径解析）。 */
  cwd?: string;
  recordInbound(msg: InboundMessage): void;
  stop(reason?: string): void;
  /** 仅在该回合活跃期间可调用；只暂存，回合末统一发送。 */
  stageAttachment?(item: StagedAttachment): StageAttachmentResult;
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
    staged?: StagedAttachment[],
  ): Promise<{ sentText: string; receipts: DeliveryReceipt[]; mediaCount?: number }>;
  sendNotice(target: DeliveryTarget, text: string, opts?: SendOpts): Promise<DeliveryReceipt>;
};
