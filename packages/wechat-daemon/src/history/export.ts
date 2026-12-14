/**
 * 导出与浏览渲染：Markdown（给人看/贴进 Obsidian）、JSONL（给脚本或后续导入用）与 CSV（给表格软件）。
 *
 * 为什么三种格式：Markdown 适合直接翻和归档，JSONL 保留全部字段（含工具事件、用量）且可流式处理，
 * 单一大 JSON 会在大库时把内存吃穿；CSV 是一行一回合的扁平视图，Excel/Numbers 能直接开。
 * 为什么 JSONL 用「一行一回合 + 内嵌事件数组」：一行即可还原一轮完整对话，导出/导入都不必 join。
 */

import fs from "node:fs";
import path from "node:path";

import { desegment } from "./search.js";
import type { HistoryStore } from "./store.js";

export type ExportFormat = "md" | "jsonl" | "csv";

export type ExportOptions = {
  format: ExportFormat;
  /** 输出文件路径；目录会被当作「自动起名」的落地目录。 */
  out: string;
  userId?: string;
  sessionId?: string;
  /** 时间窗（毫秒时间戳），闭区间。 */
  from?: number;
  to?: number;
  /** 只导出该 id 之后的回合（增量导出用）。 */
  afterId?: number;
  /** 增量模式：从上次位点接着追加，并更新位点。仅 jsonl 支持。 */
  incremental?: boolean;
  /** 最多导出多少个回合（UI 下载用），按时间正序取前 N 个。 */
  maxTurns?: number;
  /** 只渲染到内存里，不碰文件系统（UI 直接把内容当下载发出）。 */
  dryRun?: boolean;
  /** 内存渲染的上限（字节）：到顶就报错，别把一个几 GB 的库拼进内存。 */
  maxBytes?: number;
  now?: number;
};

export type ExportResult = {
  path: string;
  turns: number;
  bytes: number;
  /** 本次导出到的最大回合 id；下次增量接着用。 */
  lastTurnId?: number;
  appended?: boolean;
  note?: string;
  /** dryRun 时返回的内容与建议文件名。 */
  text?: string;
  filename?: string;
};

const WATERMARK_KEY = "export:last_turn";

/** 增量水位按「范围」分开存：导出过 A 会话后再导 B，不能把 B 当成「A 的位点之后」直接跳过。 */
function watermarkKey(opts: ExportOptions): string {
  return opts.userId || opts.sessionId
    ? `${WATERMARK_KEY}:${opts.userId ?? ""}:${opts.sessionId ?? ""}`
    : WATERMARK_KEY;
}

type ExportTurn = {
  turn_id: number;
  session_id: string;
  user_id: string;
  kind: string;
  origin?: string | null;
  agent: string;
  model?: string | null;
  session_ref?: string | null;
  task_id?: number | null;
  status: string;
  error?: string | null;
  input_text?: string | null;
  injected?: string | null;
  attachments?: string | null;
  quote?: string | null;
  started_at: number;
  ended_at?: number | null;
  duration_ms?: number | null;
  prompt_chars?: number | null;
  answer_chars?: number | null;
  sent_text?: string | null;
  out_media?: number | null;
  usage_used?: number | null;
  usage_size?: number | null;
  attempts?: number | null;
  short_id?: number | null;
  label?: string | null;
  title?: string | null;
};

type ExportEvent = {
  turn_id: number;
  seq: number;
  at: number;
  type: string;
  tool_id?: string | null;
  text?: string | null;
  detail?: string | null;
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地时间（`2026-12-14 09:03:12`）：导出给用户看，必须是他自己的时区，不是 UTC。 */
export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function selectTurns(store: HistoryStore, opts: ExportOptions): ExportTurn[] {
  const where: string[] = [];
  const params: Array<string | number | null> = [];
  if (opts.userId) {
    where.push("t.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.sessionId) {
    where.push("t.session_id = ?");
    params.push(opts.sessionId);
  }
  if (opts.from !== undefined) {
    where.push("t.started_at >= ?");
    params.push(opts.from);
  }
  if (opts.to !== undefined) {
    where.push("t.started_at <= ?");
    params.push(opts.to);
  }
  if (opts.afterId !== undefined) {
    where.push("t.id > ?");
    params.push(opts.afterId);
  }
  const sql = `SELECT t.id AS turn_id, t.*, s.short_id, s.label, s.title
                 FROM chat_turns t LEFT JOIN chat_sessions s ON s.session_id = t.session_id
                ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                ORDER BY t.started_at ASC, t.id ASC
                ${opts.maxTurns ? `LIMIT ${Math.max(1, Math.floor(opts.maxTurns))}` : ""}`;
  return store.query<ExportTurn>(sql, ...params);
}

/** 一条回合的 Markdown：先写「谁说的什么」，工具事件折叠成缩进小行，避免正文淹没在日志里。 */
export function renderTurnMarkdown(turn: ExportTurn, events: ExportEvent[]): string {
  const sid = turn.short_id == null ? "?" : String(turn.short_id);
  const label = turn.label ? `${sid} · ${turn.label}` : `会话 ${sid}`;
  const head = `## ${localTime(Number(turn.started_at))} · ${label} · ${turn.agent}${turn.kind === "task" ? ` · 任务 #${turn.task_id}` : ""}`;
  const lines: string[] = [head, ""];
  const input = String(turn.input_text ?? "");
  lines.push(`**用户**`, "", input || "（空）", "");
  if (turn.injected) lines.push("**注入**", "", String(turn.injected), "");
  if (turn.attachments && turn.attachments !== "[]") {
    const names = describeAttachments(turn.attachments);
    if (names) lines.push(`**附件**：${names}`, "");
  }
  const answer = String(turn.sent_text ?? "");
  lines.push(`**${turn.agent}**`, "", answer || "（没有输出）", "");
  if (events.length > 0) {
    lines.push(`<details><summary>过程事件 ${events.length} 条</summary>`, "");
    for (const e of events) {
      const bits = [`${localTime(Number(e.at)).slice(11)} ${e.type}`];
      if (e.tool_id) bits.push(String(e.tool_id));
      if (e.detail) bits.push(String(e.detail));
      const text = e.text ? desegment(String(e.text)) : "";
      lines.push(`- ${bits.join(" · ")}${text ? ` — ${text}` : ""}`);
    }
    lines.push("", "</details>", "");
  }
  const meta: string[] = [`状态 ${turn.status}`];
  if (turn.duration_ms != null) meta.push(`${(Number(turn.duration_ms) / 1000).toFixed(1)}s`);
  if (turn.usage_used != null && turn.usage_size != null)
    meta.push(`上下文 ${turn.usage_used}/${turn.usage_size}`);
  if (turn.error) meta.push(`错误：${String(turn.error).replace(/\s+/g, " ").slice(0, 200)}`);
  lines.push(`<sub>${meta.join(" · ")}</sub>`, "");
  return lines.join("\n");
}

/** 附件只存元数据（类型 + 微信消息号），导出时展开成人能读的一行。 */
export function describeAttachments(raw: string): string {
  const KIND_LABEL: Record<string, string> = {
    image: "图片",
    file: "文件",
    video: "视频",
    voice: "语音",
    link: "链接",
  };
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return "";
    return arr
      .map((a: any) => {
        const rawKind = String(a?.type ?? a?.kind ?? "附件");
        const kind = KIND_LABEL[rawKind] ?? rawKind;
        const name = a?.name ? `「${a.name}」` : "";
        const mid = a?.messageId ? `（msg ${a.messageId}）` : "";
        return `${kind}${name}${mid}`;
      })
      .join("、");
  } catch {
    return "";
  }
}

function defaultFileName(format: ExportFormat, now: number): string {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const ext = format === "md" ? "md" : format === "jsonl" ? "jsonl" : "csv";
  return `聊天记录-${stamp}.${ext}`;
}

/** 自动落地的文件名撞车时补 `-2`、`-3`…：同一秒里手动导两次不能静默覆盖前一份。 */
function uniquePath(target: string): string {
  if (!fs.existsSync(target)) return target;
  const ext = path.extname(target);
  const base = target.slice(0, target.length - ext.length);
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${base}-${Date.now()}${ext}`;
}

const EVENTS_SQL =
  "SELECT turn_id, seq, at, type, tool_id, text, detail FROM chat_events WHERE turn_id = ? ORDER BY seq ASC";

/** 一轮的扁平行：事件数只给计数，正文只保留输入/输出——CSV 适合扫，不适合装深层结构。 */
function turnCsvColumns(turn: ExportTurn, eventCount: number): string[] {
  const cell = (v: unknown): string => {
    const raw = v == null ? "" : String(v);
    // 公式注入：Excel/Sheets 会把 = + - @ 开头的单元格当公式执行，前置单引号强制当文本。
    const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const usage =
    turn.usage_used == null ? "" : `${Number(turn.usage_used)}/${Number(turn.usage_size ?? 0)}`;
  return [
    String(turn.turn_id),
    turn.short_id == null ? "" : String(turn.short_id),
    turn.label ?? "",
    localTime(Number(turn.started_at)),
    turn.duration_ms == null ? "" : String(Number(turn.duration_ms)),
    turn.agent,
    turn.kind,
    turn.task_id == null ? "" : String(turn.task_id),
    turn.status,
    turn.error ?? "",
    turn.input_text ?? "",
    turn.sent_text ?? "",
    turn.answer_chars == null ? "" : String(turn.answer_chars),
    usage,
    String(eventCount),
  ].map(cell);
}

const CSV_HEADER = [
  "回合",
  "会话",
  "会话标题",
  "时间",
  "耗时ms",
  "Agent",
  "来源",
  "任务号",
  "状态",
  "错误",
  "输入",
  "输出",
  "输出字数",
  "用量",
  "事件数",
];

/** 导出主入口：写文件 + （增量时）更新位点。目录不存在就建，路径是目录就自动起名。 */
export function exportHistory(store: HistoryStore, opts: ExportOptions): ExportResult {
  const now = opts.now ?? Date.now();
  const incremental = opts.incremental === true && opts.format === "jsonl";
  const markKey = watermarkKey(opts);
  const afterId =
    incremental && opts.afterId === undefined ? Number(store.metaGet(markKey) ?? 0) : opts.afterId;

  let outPath = path.resolve(opts.out);
  let isDir = false;
  try {
    isDir = fs.statSync(outPath).isDirectory();
  } catch {
    isDir = opts.out.endsWith("/") || opts.out.endsWith("\\");
  }
  if (opts.dryRun) {
    outPath = defaultFileName(opts.format, now);
  } else if (isDir || !path.extname(outPath)) {
    fs.mkdirSync(outPath, { recursive: true });
    outPath = uniquePath(path.join(outPath, defaultFileName(opts.format, now)));
  } else {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
  }

  const turns = selectTurns(store, { ...opts, afterId });
  const appended =
    !opts.dryRun && incremental && fs.existsSync(outPath) && fs.statSync(outPath).size > 0;

  const finish = (content: string, extra: Partial<ExportResult> = {}): ExportResult => {
    const bytes = Buffer.byteLength(content, "utf-8");
    if (opts.dryRun) {
      return {
        path: "",
        turns: turns.length,
        bytes,
        text: content,
        filename: path.basename(outPath),
        ...extra,
      };
    }
    return { path: outPath, turns: turns.length, bytes, ...extra };
  };

  if (turns.length === 0 && !appended) {
    // 没有记录也算「导成功」：生成一个空文件，用户能看到「确实没有」而不是「命令没生效」。
    if (opts.format === "md") return writeOrReturn("# 聊天记录\n\n（这个范围内没有记录）\n");
    if (opts.format === "csv") return writeOrReturn(`\uFEFF${CSV_HEADER.join(",")}\n`);
    return writeOrReturn("");
  }

  if (opts.format === "jsonl") {
    const lines: string[] = [];
    let rendered = 0;
    for (const t of turns) {
      const events = store.query<ExportEvent>(EVENTS_SQL, t.turn_id);
      const line = JSON.stringify({
        session: sessionMetaOf(t),
        turn: turnJson(t),
        events,
      });
      rendered += Buffer.byteLength(`${line}\n`, "utf-8");
      if (opts.maxBytes && rendered > opts.maxBytes)
        throw new Error(`导出内容超过 ${opts.maxBytes} 字节上限，请缩小范围`);
      lines.push(line);
    }
    const content = `${lines.join("\n")}${lines.length ? "\n" : ""}`;
    const lastTurnId = turns.length > 0 ? Number(turns[turns.length - 1]!.turn_id) : afterId;
    if (!opts.dryRun && incremental && lastTurnId !== undefined && lastTurnId > 0) {
      store.metaSet(markKey, String(lastTurnId));
    }
    const extra: Partial<ExportResult> = { appended };
    if (lastTurnId !== undefined && lastTurnId > 0) extra.lastTurnId = lastTurnId;
    if (opts.dryRun) return finish(content, extra);
    // 只有真增量才追加：非增量写同一个路径是「重新导出」，追加会把旧数据和表头混在一起。
    if (appended) fs.appendFileSync(outPath, content, "utf-8");
    else fs.writeFileSync(outPath, content, "utf-8");
    return finish(content, extra);
  }

  if (opts.format === "csv") {
    const rows = [CSV_HEADER.join(",")];
    for (const t of turns) {
      const count = Number(
        store.query<{ n: number }>(
          "SELECT COUNT(*) AS n FROM chat_events WHERE turn_id = ?",
          t.turn_id,
        )[0]?.n ?? 0,
      );
      rows.push(turnCsvColumns(t, count).join(","));
    }
    // BOM 让 Excel 直接认出 UTF-8，不然中文全是乱码。
    return writeOrReturn(`\uFEFF${rows.join("\n")}\n`);
  }

  // Markdown：整篇重写（增量对 md 没有意义，写半截文件比覆盖更糟）。
  const header = [
    "# 聊天记录",
    "",
    `- 导出时间：${localTime(now)}`,
    `- 范围：${opts.sessionId ? `会话 ${opts.sessionId}` : opts.userId ? `用户 ${opts.userId}` : "全部"}`,
    `- 回合数：${turns.length}`,
    "",
    "---",
    "",
  ].join("\n");
  const body = turns
    .map((t) => renderTurnMarkdown(t, store.query<ExportEvent>(EVENTS_SQL, t.turn_id)))
    .join("\n");
  return writeOrReturn(`${header}${body}`);

  function writeOrReturn(content: string): ExportResult {
    if (!opts.dryRun) fs.writeFileSync(outPath, content, "utf-8");
    return finish(content);
  }
}

function sessionMetaOf(t: ExportTurn): Record<string, unknown> {
  return {
    sessionId: t.session_id,
    shortId: t.short_id ?? null,
    label: t.label ?? null,
    title: t.title ?? null,
    userId: t.user_id,
    agent: t.agent,
  };
}

function turnJson(t: ExportTurn): Record<string, unknown> {
  return {
    id: t.turn_id,
    kind: t.kind,
    origin: t.origin ?? null,
    agent: t.agent,
    model: t.model ?? null,
    sessionRef: t.session_ref ?? null,
    taskId: t.task_id ?? null,
    status: t.status,
    error: t.error ?? null,
    input: t.input_text ?? null,
    injected: t.injected ?? null,
    attachments: t.attachments ? safeJson(t.attachments) : null,
    quote: t.quote ? safeJson(t.quote) : null,
    startedAt: Number(t.started_at),
    endedAt: t.ended_at == null ? null : Number(t.ended_at),
    durationMs: t.duration_ms == null ? null : Number(t.duration_ms),
    promptChars: t.prompt_chars ?? null,
    answerChars: t.answer_chars ?? null,
    sentText: t.sent_text ?? null,
    outMedia: t.out_media ?? null,
    usage:
      t.usage_used == null ? null : { used: Number(t.usage_used), size: Number(t.usage_size ?? 0) },
    attempts: t.attempts ?? null,
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
