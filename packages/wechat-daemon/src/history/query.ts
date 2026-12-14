/**
 * 浏览查询层：会话列表、回合列表、单回合时间线、统计。
 *
 * 为什么单独一层而不是让 CLI/UI 各写 SQL：分页口径（cursor=时间+id）、上限（单页 ≤100、事件 ≤2000）、
 * 「短编号 ↔ sessionId」互换这三件事必须只有一份实现，否则 UI 和 CLI 迟早对不齐。
 * 为什么读库要单独的入口：CLI 可能在 daemon 没运行时执行；库文件不存在时应该回「还没有记录」，而不是建一个空库。
 */

import fs from "node:fs";

import { DATA_DIR } from "@wemind/wechat-ilink-core";

import { HistoryStore, historyDbPath, type EventRow } from "./store.js";
import { historySizeBytes } from "./retention.js";

/** 单页回合上限：给 UI 一个硬边界，避免「全都要」把 250MB 的库一次拉进内存。 */
export const MAX_PAGE = 100;
/** 单回合时间线事件上限：超长任务会刷几千条工具事件，浏览价值早就归零。 */
export const MAX_EVENTS = 2000;

export type SessionSummary = {
  sessionId: string;
  shortId: number;
  label?: string;
  title?: string;
  userId: string;
  agent: string;
  createdAt: number;
  lastUsedAt: number;
  turns: number;
};

export type TurnBrief = {
  id: number;
  sessionId: string;
  shortId?: number;
  sessionLabel?: string;
  userId: string;
  kind: string;
  origin?: string;
  taskId?: number;
  agent: string;
  model?: string;
  status: string;
  error?: string;
  inputText: string;
  sentText?: string;
  attachments?: unknown;
  quote?: unknown;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  answerChars?: number;
  outMedia?: number;
  usage?: { used: number; size: number };
  eventCount: number;
};

export type TurnDetail = TurnBrief & {
  sessionRef?: string;
  injected?: string;
  promptChars?: number;
  attempts?: number;
  events: EventRow[];
  /** 事件被截断时为 true：UI 要提示「这里只显示了前 2000 条」。 */
  truncated?: boolean;
};

export type ChatStats = {
  sessions: number;
  turns: number;
  events: number;
  dbBytes: number;
  oldestAt?: number;
  newestAt?: number;
  byAgent: Array<{ agent: string; turns: number }>;
  byStatus: Array<{ status: string; turns: number }>;
};

/**
 * 只读打开记录库：文件不存在返回 undefined（**不要**为了「看一眼」建空库）。
 * daemon 正在写时靠 WAL 并发读，不会卡住写入。
 */
/** 写入口（CLI 清理用）：库不存在就建，建完照常迁移；常规写入走 HistoryWriter。 */
export function openHistoryForWrite(dir: string = DATA_DIR): HistoryStore {
  return new HistoryStore(historyDbPath(dir));
}

export function openHistoryForRead(dir: string = DATA_DIR): HistoryStore | undefined {
  const dbPath = historyDbPath(dir);
  if (!fs.existsSync(dbPath)) return undefined;
  return new HistoryStore(dbPath, Date.now(), { readOnly: true });
}

type SessionRowRaw = {
  session_id: string;
  short_id: number;
  label?: string | null;
  title?: string | null;
  user_id: string;
  agent: string;
  created_at: number;
  last_used_at: number;
  turns?: number | null;
};

function sessionFrom(r: SessionRowRaw): SessionSummary {
  const out: SessionSummary = {
    sessionId: r.session_id,
    shortId: Number(r.short_id),
    userId: r.user_id,
    agent: r.agent,
    createdAt: Number(r.created_at),
    lastUsedAt: Number(r.last_used_at),
    turns: Number(r.turns ?? 0),
  };
  if (r.label) out.label = r.label;
  if (r.title) out.title = r.title;
  return out;
}

/** 会话分页游标：`lastUsedAt:shortId`。只带时间会在同毫秒的会话间跳条（或重复）。 */
export type SessionCursor = { lastUsedAt: number; shortId: number };

/** 解析/生成会话游标；非法格式返回 undefined（CLI 与 UI 共用一份口径）。 */
export function parseSessionCursor(raw: string | undefined): SessionCursor | undefined {
  if (!raw) return undefined;
  const m = /^(\d+):(\d+)$/.exec(raw.trim());
  if (!m) return undefined;
  return { lastUsedAt: Number(m[1]), shortId: Number(m[2]) };
}

/** 会话列表：按最近使用倒序，游标带短编号兜底同毫秒的顺序。 */
export function listSessions(
  store: HistoryStore,
  opts: {
    userId?: string;
    agent?: string;
    limit?: number;
    cursor?: SessionCursor;
  } = {},
): { items: SessionSummary[]; nextCursor?: string } {
  const limit = clampLimit(opts.limit, 20, MAX_PAGE);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (opts.userId) {
    where.push("s.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.agent) {
    where.push("s.agent = ?");
    params.push(opts.agent);
  }
  if (opts.cursor !== undefined) {
    where.push("(s.last_used_at < ? OR (s.last_used_at = ? AND s.short_id < ?))");
    params.push(opts.cursor.lastUsedAt, opts.cursor.lastUsedAt, opts.cursor.shortId);
  }
  const sql = `SELECT s.*, (SELECT COUNT(*) FROM chat_turns t WHERE t.session_id = s.session_id) AS turns
    FROM chat_sessions s
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY s.last_used_at DESC, s.short_id DESC
    LIMIT ?`;
  const rows = store.query<SessionRowRaw>(sql, ...params, limit + 1);
  const items = rows.slice(0, limit).map(sessionFrom);
  const more = rows.length > limit;
  const last = items[items.length - 1];
  return more && last ? { items, nextCursor: `${last.lastUsedAt}:${last.shortId}` } : { items };
}

type TurnRowRaw = {
  id: number;
  session_id: string;
  short_id?: number | null;
  label?: string | null;
  user_id: string;
  kind: string;
  origin?: string | null;
  task_id?: number | null;
  agent: string;
  model?: string | null;
  session_ref?: string | null;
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
  event_count?: number | null;
};

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function turnFrom(r: TurnRowRaw): TurnBrief {
  const out: TurnBrief = {
    id: Number(r.id),
    sessionId: r.session_id,
    userId: r.user_id,
    kind: r.kind,
    agent: r.agent,
    status: r.status,
    inputText: r.input_text ?? "",
    startedAt: Number(r.started_at),
    eventCount: Number(r.event_count ?? 0),
  };
  if (r.short_id != null) out.shortId = Number(r.short_id);
  if (r.label) out.sessionLabel = r.label;
  if (r.origin) out.origin = r.origin;
  if (r.task_id != null) out.taskId = Number(r.task_id);
  if (r.model) out.model = r.model;
  if (r.error) out.error = r.error;
  if (r.sent_text) out.sentText = r.sent_text;
  const attachments = parseJson(r.attachments);
  if (attachments !== undefined) out.attachments = attachments;
  const quote = parseJson(r.quote);
  if (quote !== undefined) out.quote = quote;
  if (r.ended_at != null) out.endedAt = Number(r.ended_at);
  if (r.duration_ms != null) out.durationMs = Number(r.duration_ms);
  if (r.answer_chars != null) out.answerChars = Number(r.answer_chars);
  if (r.out_media != null) out.outMedia = Number(r.out_media);
  if (r.usage_used != null && r.usage_size != null)
    out.usage = { used: Number(r.usage_used), size: Number(r.usage_size) };
  return out;
}

/** 会话短编号 → sessionId；找不到返回 undefined（CLI 用它支持 `wemind chat show 8000`）。 */
export function resolveSessionId(
  store: HistoryStore,
  opts: { userId?: string; sessionId?: string; shortId?: number },
): string | undefined {
  if (opts.sessionId) return opts.sessionId;
  if (opts.shortId === undefined) return undefined;
  const sql = opts.userId
    ? "SELECT session_id FROM chat_sessions WHERE short_id = ? AND user_id = ?"
    : "SELECT session_id FROM chat_sessions WHERE short_id = ? ORDER BY last_used_at DESC";
  const params = opts.userId ? [opts.shortId, opts.userId] : [opts.shortId];
  const row = store.query<{ session_id: string }>(sql, ...params)[0];
  return row?.session_id;
}

/** 某会话的回合列表（不含事件），时间倒序；`cursor` 用上一个回合的 id 更稳（id 单调）。 */
export function listTurns(
  store: HistoryStore,
  opts: {
    sessionId: string;
    /** UI 会话隔离：只返回该用户的回合；不传表示内部/CLI 不限制。 */
    userId?: string;
    limit?: number;
    cursor?: number;
    before?: number;
  } = {
    sessionId: "",
  },
): { items: TurnBrief[]; nextCursor?: number } {
  const limit = clampLimit(opts.limit, 30, MAX_PAGE);
  const where = ["t.session_id = ?"];
  const params: Array<string | number> = [opts.sessionId];
  if (opts.userId) {
    where.push("t.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.cursor !== undefined) {
    where.push("t.id < ?");
    params.push(opts.cursor);
  }
  if (opts.before !== undefined) {
    where.push("t.started_at < ?");
    params.push(opts.before);
  }
  const rows = store.query<TurnRowRaw>(
    `SELECT t.*, s.short_id, s.label,
            (SELECT COUNT(*) FROM chat_events e WHERE e.turn_id = t.id) AS event_count
     FROM chat_turns t LEFT JOIN chat_sessions s ON s.session_id = t.session_id
     WHERE ${where.join(" AND ")}
     ORDER BY t.started_at DESC, t.id DESC
     LIMIT ?`,
    ...params,
    limit + 1,
  );
  const items = rows.slice(0, limit).map(turnFrom);
  const more = rows.length > limit;
  return more && items.length ? { items, nextCursor: items[items.length - 1].id } : { items };
}

/** 单回合详情（含事件时间线）；不存在返回 undefined。 */
export function getTurn(
  store: HistoryStore,
  id: number,
  opts: { maxEvents?: number; userId?: string } = {},
): TurnDetail | undefined {
  const row = store.query<TurnRowRaw>(
    `SELECT t.*, s.short_id, s.label,
            (SELECT COUNT(*) FROM chat_events e WHERE e.turn_id = t.id) AS event_count
     FROM chat_turns t LEFT JOIN chat_sessions s ON s.session_id = t.session_id
     WHERE t.id = ? ${opts.userId ? "AND t.user_id = ?" : ""}`,
    ...(opts.userId ? [id, opts.userId] : [id]),
  )[0];
  if (!row) return undefined;
  const maxEvents = clampLimit(opts.maxEvents, MAX_EVENTS, MAX_EVENTS);
  const events = store.query<EventRow>(
    `SELECT seq, at, type, tool_id AS toolId, text, detail
     FROM chat_events WHERE turn_id = ? ORDER BY seq ASC LIMIT ?`,
    id,
    maxEvents + 1,
  );
  const truncated = events.length > maxEvents;
  const detail: TurnDetail = {
    ...turnFrom(row),
    events: events.slice(0, maxEvents).map((e) => {
      const out: EventRow = {
        seq: Number(e.seq),
        at: Number(e.at),
        type: e.type,
      };
      if (e.toolId) out.toolId = e.toolId;
      if (e.text) out.text = e.text;
      if (e.detail) out.detail = e.detail;
      return out;
    }),
  };
  if (row.session_ref) detail.sessionRef = row.session_ref;
  if (row.injected) detail.injected = row.injected;
  if (row.prompt_chars != null) detail.promptChars = Number(row.prompt_chars);
  if (row.attempts != null) detail.attempts = Number(row.attempts);
  if (truncated) detail.truncated = true;
  return detail;
}

/** 统计（总览页用）：一次查询把「多少轮、多少会话、多大、最早最晚、按 agent/状态分布」都算出来。 */
export function chatStats(store: HistoryStore, userId?: string): ChatStats {
  const w = userId ? "WHERE user_id = ?" : "";
  const p: Array<string> = userId ? [userId] : [];
  const turns = store.query<{ n: number }>(`SELECT COUNT(*) AS n FROM chat_turns ${w}`, ...p)[0];
  const sessions = store.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_sessions ${w}`,
    ...p,
  )[0];
  const events = store.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM chat_events e JOIN chat_turns t ON t.id = e.turn_id ${userId ? "WHERE t.user_id = ?" : ""}`,
    ...p,
  )[0];
  const span = store.query<{ oldest: number | null; newest: number | null }>(
    `SELECT MIN(started_at) AS oldest, MAX(started_at) AS newest FROM chat_turns ${w}`,
    ...p,
  )[0];
  const byAgent = store.query<{ agent: string; n: number }>(
    `SELECT agent, COUNT(*) AS n FROM chat_turns ${w} GROUP BY agent ORDER BY n DESC`,
    ...p,
  );
  const byStatus = store.query<{ status: string; n: number }>(
    `SELECT status, COUNT(*) AS n FROM chat_turns ${w} GROUP BY status ORDER BY n DESC`,
    ...p,
  );
  const stats: ChatStats = {
    sessions: Number(sessions?.n ?? 0),
    turns: Number(turns?.n ?? 0),
    events: Number(events?.n ?? 0),
    dbBytes: historySizeBytes(store.path),
    byAgent: byAgent.map((r) => ({ agent: r.agent, turns: Number(r.n) })),
    byStatus: byStatus.map((r) => ({ status: r.status, turns: Number(r.n) })),
  };
  if (span?.oldest != null) stats.oldestAt = Number(span.oldest);
  if (span?.newest != null) stats.newestAt = Number(span.newest);
  return stats;
}

function clampLimit(raw: number | undefined, dflt: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return dflt;
  return Math.max(1, Math.min(Math.trunc(raw), max));
}
