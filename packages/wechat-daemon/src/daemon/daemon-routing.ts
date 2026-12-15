import type {
  FileItem,
  ImageItem,
  MessageItem,
  PartialText,
  RefMessage,
  VideoItem,
  VoiceItem,
  WeixinMessage,
} from "@wemind/wechat-ilink-core";
import { MessageItemType } from "@wemind/wechat-ilink-core";
import { isPromptTimeout } from "../acp/protocol/acp-connection.js";
import { authHint } from "../agents/brain-agents.js";
import {
  parseChatCommand,
  parseTaskCommand,
  type ChatCommand,
  type TaskCommand,
} from "../ipc/chat-commands.js";
import { providerIssue } from "../tasks/task-manager.js";
import { resolvePartialQuote } from "./partial-quote.js";

/**
 * 三档进度（按最终答案到达时间）：
 * - <5s：只发最终答案；
 * - 5–15s：第 5s 发「收到」；
 * - ≥15s：第 5s 发「收到」，第 15s 再发第二条（正文已开始→「整理回复」，否则→「还在处理中」）。
 * 固定提示让位于已有进度：5s 时已发过工具/心跳/图片/重试提示就不再发确认；15s 的第二条要求距上一条非确认进度 ≥5s。
 */
export const PROGRESS_ACK_DELAY_MS = 5_000;
export const PROGRESS_SECOND_NOTICE_MS = 15_000;
export const PROGRESS_NOTICE_GAP_MS = 5_000;

/** 第 5s 的即时确认：只在还没有任何可见进度时发（有进度就顶替它）。 */
export function shouldShowAck(progressSent: boolean): boolean {
  return !progressSent;
}

/** 第 15s 的第二条：最终答案未发出，且距上一条非确认进度至少 5s（确认本身不算，否则它会挡住第二条）。 */
export function shouldShowSecondNotice(
  elapsedMs: number,
  finalStarted: boolean,
  sinceNonAckProgressMs: number,
): boolean {
  return (
    !finalStarted &&
    elapsedMs >= PROGRESS_SECOND_NOTICE_MS &&
    sinceNonAckProgressMs >= PROGRESS_NOTICE_GAP_MS
  );
}

/** 第 15s 第二条的措辞：正文已开始 → 整理回复；还在思考/跑工具 → 还在处理中。 */
export function secondNoticeText(answerStarted: boolean): string {
  return answerStarted ? "✍️ 正在整理回复…" : "⏳ 还在处理中…";
}

/** 分类大脑错误：backend=模型后端瞬时错误(可多重试)；timeout=超时/卡死；other=其它。 */
function classifyBrainError(e: unknown): "timeout" | "backend" | "other" {
  const s = String(e instanceof Error ? e.message : e);
  if (
    /-32603|internal error|please try again|response stream|overloaded|rate.?limit|\b(429|503)\b/i.test(
      s,
    )
  )
    return "backend";
  if (/idle timeout|no-first-frame|timeout/i.test(s)) return "timeout";
  return "other";
}
/**
 * 一次大脑失败该怎么处置：provider 侧（余额/额度、密钥鉴权、计费、模型不存在）是**永久**错误——
 * 重试只是又白失败一轮，何况每次重试都要先冷启动一个 agent 进程；这类只试 1 次，直接把原因告诉用户。
 * 其余沿用老规矩：backend（`-32603`/限流等瞬时错误）3 次，timeout/其它 2 次。
 */
export function brainFailurePlan(e: unknown): { attemptLimit: number; category: string } {
  const prov = providerIssue(e);
  if (prov) return { attemptLimit: 1, category: `provider：${prov}` };
  const cat = classifyBrainError(e);
  // prompt 超时已在回合内处理过（重建进程 + session/load + 重试一次），这里再试只会把总时长翻倍。
  if (isPromptTimeout(e)) return { attemptLimit: 1, category: cat };
  return { attemptLimit: cat === "backend" ? 3 : 2, category: cat };
}
/** 按错误类型给用户的失败提示。`agentName` 用于给特定 agent 补专属建议（如 Cline 的自定义 provider 要设环境变量）。 */
export function brainErrorMessage(e: unknown, agentName?: string): string {
  const prov = providerIssue(e);
  if (prov) {
    // 余额/计费在 provider 侧处理完，重发消息即可（daemon 不用重启）；
    // 密钥/模型类常常是刚在本机改过登录态或 brain.json——运行中的 daemon 不重读配置、也不重新同步凭据（槽位启动时种入），
    // 必须重启一次才生效，所以这句提示要说全，否则用户会陷入「改了、重发、还是错」。
    // Cline 是例外：自定义 provider 只认启动环境里的 CLINE_PROVIDER/CLINE_API_KEY，重启不带变量照样失败——
    // 用 agent 专属提示顶掉通用那句（`authHint`）。
    const auth = agentName ? authHint(agentName, String(e instanceof Error ? e.message : e)) : "";
    const hint = auth
      ? ` ${auth}`
      : prov === "密钥/鉴权有问题" || prov === "模型不可用"
        ? "若刚在本机改过登录态或模型配置，还要重启一次 daemon（wemind restart）才会读到。"
        : "";
    return `（这次没答上来：${prov}。这类问题重试不会好——把账号/模型处理好后把消息再发一次就行。${hint}）`;
  }
  switch (classifyBrainError(e)) {
    case "backend":
      return "（模型后端临时出错了，自动重试多次仍失败，请稍后把消息再发一次）";
    case "timeout":
      return "（这次处理超时/卡住被中断了，重试也没成功——可把任务拆小一点再发）";
    default:
      return "（处理出错了，请把消息再发一次试试）";
  }
}

/** 一条入站消息里可交给大脑的附件（图片/语音/文件/视频）。 */
export type InboundAttachment =
  | { kind: "image"; item: ImageItem }
  | { kind: "voice"; item: VoiceItem }
  | { kind: "file"; item: FileItem }
  | { kind: "video"; item: VideoItem };

/** 入站引用解析：查本地聊天记录反查被引用原消息。返回 undefined = 没查到（仍按原占位文案走）。 */
export type QuoteResolver = (
  userId: string,
  svrId: string,
) => QuoteResolverResult | string | undefined;

export type QuoteResolverResult = {
  /** 原消息正文（或媒体占位）。 */
  body?: string;
  /** 原文被引用片段的 partial_text：给了就由调用方用 resolvePartialQuote 切。 */
  partial?: PartialText;
};
export type QuoteContext = {
  /** 被引用消息的正文摘要（text/voice 转写/文件名/媒体占位）。 */
  body?: string;
  /** 服务端消息 ID；没有正文时用于提示「未缓存」。 */
  svrId?: string;
  /** 只引用了原文一段时的片段元数据（协议 PartialText）；有值时按它从 body 切。 */
  partial?: PartialText;
};

export type InboundParts = {
  text: string;
  attachments: InboundAttachment[];
  quote?: QuoteContext;
  /** 当前 daemon 不认识、也没有任何可用内容的 item 类型（给用户明确提示，不再静默丢）。 */
  unsupportedTypes: number[];
};

/** 从被引用的 item 里提取一句可读正文（不下载媒体）。 */
function quotedItemText(item: MessageItem | undefined): string {
  if (!item) return "";
  switch (item.type) {
    case MessageItemType.TEXT:
      return item.text_item?.text ?? "";
    case MessageItemType.VOICE:
      return item.voice_item?.text ?? "";
    case MessageItemType.IMAGE:
      return "[图片]";
    case MessageItemType.FILE:
      return item.file_item?.file_name ? `[文件: ${item.file_item.file_name}]` : "[文件]";
    case MessageItemType.VIDEO:
      return "[视频]";
    default:
      return "";
  }
}

function quoteFrom(ref: RefMessage | undefined): QuoteContext | undefined {
  if (!ref) return undefined;
  const parts: string[] = [];
  if (ref.title?.trim()) parts.push(ref.title.trim());
  const body = quotedItemText(ref.message_item);
  if (body) parts.push(body);
  return {
    body: parts.length ? parts.join(" | ") : undefined,
    svrId: ref.svr_id?.trim() || ref.message_item?.msg_id?.trim() || undefined,
    partial: ref.partial_text,
  };
}

/**
 * 把一条 WeixinMessage 拆成文本、附件和引用上下文。
 * 纯文本/语音转写走 text；媒体附件保留原 item，由 worker 下载（不阻塞 poller）。
 */
export function extractInbound(msg: WeixinMessage): InboundParts {
  const textParts: string[] = [];
  const attachments: InboundAttachment[] = [];
  const unsupportedTypes: number[] = [];
  let quote: QuoteContext | undefined;

  for (const it of msg.item_list ?? []) {
    if (!quote && it.ref_msg) quote = quoteFrom(it.ref_msg);
    switch (it.type) {
      case MessageItemType.TEXT:
        if (it.text_item?.text) textParts.push(it.text_item.text);
        break;
      case MessageItemType.VOICE: {
        // 微信侧语音转文字（省事路）：有转写就只当文本，不再算附件——否则会误触发下载提示，
        // 还会把「结束任务」「继续」这类语音指令挡在快车道/任务续跑之外。
        const transcript = it.voice_item?.text?.trim();
        if (transcript) textParts.push(transcript);
        else if (it.voice_item) attachments.push({ kind: "voice", item: it.voice_item });
        break;
      }
      case MessageItemType.IMAGE:
        if (it.image_item) attachments.push({ kind: "image", item: it.image_item });
        break;
      case MessageItemType.FILE:
        if (it.file_item) attachments.push({ kind: "file", item: it.file_item });
        break;
      case MessageItemType.VIDEO:
        if (it.video_item) attachments.push({ kind: "video", item: it.video_item });
        break;
      case MessageItemType.TOOL_CALL_START:
      case MessageItemType.TOOL_CALL_RESULT:
        // 工具进度 item 一般只出现在 BOT 方向；若服务端回显，忽略即可（不是用户内容）。
        break;
      default:
        if (typeof it.type === "number") unsupportedTypes.push(it.type);
        break;
    }
  }

  return {
    text: textParts.join("\n").trim(),
    attachments,
    quote,
    unsupportedTypes,
  };
}

export function extractText(msg: WeixinMessage): string {
  return extractInbound(msg).text;
}

/**
 * 把引用上下文拼成 prompt 前缀；没有引用时返回空串。
 *
 * 正文优先用服务端下发的；没有但带了 svrId 时查本地聊天记录（resolveQuote）。
 * 带 partial_text 时只取被引用的那一段：服务端/本地拿到的都是原文全文，切出片段才是用户引用的话。
 */
export function formatQuote(
  quote: QuoteContext | undefined,
  resolveQuote?: QuoteResolver,
  userId?: string,
): string {
  if (!quote) return "";
  let body = quote.body;
  let resolved: QuoteResolverResult | undefined;
  if (!body && quote.svrId && resolveQuote && userId) {
    try {
      const r = resolveQuote(userId, quote.svrId);
      if (typeof r === "string") resolved = { body: r };
      else resolved = r;
    } catch {
      resolved = undefined;
    }
    body = resolved?.body;
  }
  const partial = quote.partial ?? resolved?.partial;
  if (body && partial) {
    const r = resolvePartialQuote(body, partial);
    if (r.resolved) body = r.resolved;
    // 索引对不上：仍给全文（总比「未缓存」有用），由模型自己找。
  }
  if (body) return `[引用消息] ${body}`;
  if (quote.svrId) return "[引用消息内容未缓存]";
  return "";
}

/** 没有可交给大脑的正文/媒体时，返回给用户的明确提示（不进大脑）；有内容则返回 null。 */
export function contentlessNotice(parts: {
  text: string;
  mediaCount: number;
  unsupportedTypes: number[];
  quote?: QuoteContext;
}): string | null {
  if (parts.text.trim() || parts.mediaCount > 0) return null;
  const notes: string[] = [];
  if (parts.unsupportedTypes.length)
    notes.push(
      `暂不支持这条消息的类型（item type=${parts.unsupportedTypes.join(",")}）。可以改用文字、图片、文件、视频或语音再发一次。`,
    );
  // 引用缓存尚未实现：服务端常只给 svr_id，此时不能静默丢，也不能拿空 prompt 去问大脑。
  if (parts.quote)
    notes.push(
      "只收到一条引用，但微信没有提供引用内容、本地也没有缓存原消息；请把要说的话一起打出来。",
    );
  return notes.length ? notes.join("\n") : null;
}

/**
 * 工具步骤文案要短：无论来源是 purpose、rawInput detail 还是 title，都压成一行并截断，
 * 避免 pi 这类 agent 把整段 shell 命令/脚本塞进微信进度消息。
 */
function clipSummary(s: string, max = 60): string {
  const text = s.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 工具标题中文化（无 purpose 时的兜底）。 */
export function zhTool(t: string): string {
  return t
    .replace(/^Searching the web for:?\s*/i, "联网搜索：")
    .replace(/^Running:?\s*/i, "执行：")
    .replace(/^Reading\s+/i, "读取 ")
    .replace(/^Writing\s+/i, "写入 ")
    .replace(/^Finding\s+/i, "查找 ");
}

/** 工具类型 → 中文动词（有 detail 时拼成「动词 参数」；没有 detail 则回退到标题）。 */
const TOOL_VERB: Record<string, string> = {
  read: "读取",
  edit: "修改",
  write: "写入",
  execute: "执行",
  search: "搜索",
  fetch: "访问",
  delete: "删除",
};

/**
 * 工具步骤的可读文案：优先 agent 自己给的人话 purpose，其次从 rawInput 取出的短参数（command/路径/query…），
 * 最后才用工具标题。长命令由协议层截断，这里只负责语义化，避免微信里出现整段原始参数。
 */
export function toolSummary(
  kind?: string,
  title?: string,
  purpose?: string,
  detail?: string,
): string {
  const p = purpose?.trim();
  if (p) return clipSummary(zhTool(p));
  const d = detail?.trim();
  if (d) {
    const verb = TOOL_VERB[kind ?? ""];
    return clipSummary(verb ? `${verb} ${d}` : d);
  }
  if (title?.trim()) return clipSummary(zhTool(title.trim()));
  return "调用工具";
}

/** 按工具类型给图标。 */
export function toolIcon(kind?: string): string {
  switch (kind) {
    case "read":
      return "📄";
    case "search":
      return "🔍";
    case "execute":
      return "⌨️";
    case "fetch":
      return "🌐";
    case "edit":
    case "write":
      return "✏️";
    case "delete":
      return "🗑️";
    default:
      return "🔧";
  }
}

/**
 * 解析控制指令（命中则由 daemon 直接处理，不转发给 brain）。
 * 表与解析逻辑都在 chat-commands.ts（`manage.ts` 也要用它渲染 `wemind help`，故不能留在这里）。
 */
export function parseControl(text: string): ChatCommand | null {
  return parseChatCommand(text);
}

/** 解析「明确发给 worker」指令：任务 [agent：]正文 / >xxx / #编号 正文 / 任务列表 / 结束任务 [编号]。 */
export function parseTaskControl(text: string): TaskCommand | null {
  return parseTaskCommand(text);
}

/**
 * 解析「明确问大脑」逃逸前缀，命中返回去前缀后的文本（强制走 brain，即使收件人/worker 在等你）。
 * 支持：`问大脑 xxx` / `问大脑：xxx`（历史宽松，分隔符可选）、`给大脑：xxx`、`大脑：xxx` / `大脑 xxx`、`brain: xxx` / `brain xxx`（大小写不敏感）。
 * `大脑` / `brain` 必须带分隔符（冒号或空白）：「大脑的工作原理…」「brainstorm」是普通消息，不是逃逸。
 * `给大脑` 只认**冒号**（`给大脑：`）：「给大脑一点时间」这类自然句带空格，不该被当成逃逸吞掉正文。
 * 带斜杠的 `/brain` 是「切换大脑」指令，不在此列。逃逸是**一次性**的：问完仍留在收件人模式。
 */
export function parseBrainEscape(text: string): string | null {
  const m = text
    .trim()
    .match(
      /^(?:问大脑\s*[:：]?\s*|给大脑\s*[:：]\s*|(?:大脑|brain)\s*[:：]\s*|(?:大脑|brain)\s+)([^:：\s][\s\S]*)$/i,
    );
  return m ? m[1].trim() : null;
}

/**
 * 「拒绝」类短句：只认整句，避免把普通聊天里的“拒绝”误当取消指令。
 * 去掉首尾引号/空白和句末标点后比较；这是 brain 派活 10 秒窗口的唯一取消词。
 */
export function isDelegationReject(text: string | undefined): boolean {
  const t = (text ?? "")
    .trim()
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "")
    .replace(/[。.!！?？]+$/g, "")
    .trim();
  return t === "拒绝" || t === "别派了" || t === "你来做";
}

/**
 * 这条消息是否走**快车道**：控制指令与任务指令不经过大脑，不该排在一条十几分钟的大脑回合后面。
 * 问大脑/大脑/brain 逃逸前缀永远走大脑。
 * 带附件的消息一律走大脑：控制/任务指令目前不处理附件，放快车道会静默丢掉用户发来的文件。
 * 注意：切脑 / 会话 / 交接也在快车道，但它们要操作同一个 ACP 连接，仍会在 ACP 门口等当前回合结束——那是语义要求，不是排队阻塞。
 *
 * 裸「继续」不在快车道（2026-12-09 收缩）：它只用于「连发上限暂停进度」的恢复，在 `poller.ts` 里拦下；
 * 任务续跑一律显式寻址——`#<编号> 继续`（`parseTaskControl` 已覆盖）或「全部继续」（控制指令）。
 */
export function isFastLane(text: string, attachmentCount = 0): boolean {
  if (attachmentCount > 0) return false;
  const t = (text ?? "").trim();
  if (!t || parseBrainEscape(t)) return false;
  if (parseControl(t) || parseTaskControl(t)) return true;
  return isDelegationReject(t);
}

/**
 * direct 模式下「加载/卸载 MCP」没有 WeMind 侧可写的激活集：不拦截，原样交给 Agent 自己处理。
 * `managed` 仍由 daemon 维护激活集。
 */
export function passMcpToggleToBrain(cmd: ChatCommand | null, direct: boolean): boolean {
  return direct && !!cmd && (cmd.kind === "add" || cmd.kind === "remove");
}
