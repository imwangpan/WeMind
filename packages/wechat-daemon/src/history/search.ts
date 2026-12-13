/**
 * 全文检索：把「用户敲的关键词」翻译成一次 SQL 查询（短语优先，模糊兜底，LIKE 最后）。
 *
 * 为什么要分三层：
 * 1. 短语（默认）——顺序敏感、双字可搜，最常见也最准；
 * 2. 模糊（NEAR）——零命中后才自动降级，解决「记错一个字」；
 * 3. LIKE——只在短窗口（≤7 天）里兜底，日志长了会全表扫，属于「慢也比搜不到强」的最后手段。
 *    **关键：用 LIKE 兜底时必须显式声明 `degraded: "like"`**，让上层（CLI/UI/日志）知道这次结果的性能口径变了，
 *    而不是悄悄扫了一遍全表。
 */

import { buildMatchExpr, likePattern, type MatchMode } from "./segment.js";
import type { HistoryStore } from "./store.js";

/** LIKE 兜底只允许在这么短的时间窗口内用（天）。 */
export const LIKE_FALLBACK_MAX_DAYS = 7;

export type SearchOptions = {
  query: string;
  /** 只看这个人的记录（账号内多用户隔离）。 */
  userId?: string;
  /** 只搜某一场会话。 */
  sessionId?: string;
  /** 只看最近 N 天；不传=全库。 */
  days?: number;
  limit?: number;
  /** 强制走 NEAR 模糊匹配（用户勾了「模糊」时）。 */
  fuzzy?: boolean;
  now?: number;
};

export type SearchHit = {
  turnId: number;
  sessionId: string;
  shortId?: number;
  label?: string;
  startedAt: number;
  status: string;
  agent: string;
  /** 命中片段（已去掉按字切分的空格）；FTS 之外的回退路径返回截断后的原文。 */
  snippet: string;
};

export type SearchResult = {
  mode: MatchMode | "like" | "none";
  hits: SearchHit[];
  /** 走了 LIKE 慢路径时为 `like`：上层据此刻提示「结果可能慢」，而不是静默扫表。 */
  degraded?: "like";
  /** LIKE 兜底实际扫描的天数（用户要的窗口超过上限时会被收窄）。 */
  scannedDays?: number;
  note?: string;
};

type Row = {
  turn_id: number;
  session_id: string;
  short_id?: number | null;
  label?: string | null;
  started_at: number;
  status: string;
  agent: string;
  snippet?: string | null;
  input_text?: string | null;
  sent_text?: string | null;
};

/** 把按字切分产生的空格收掉，只保留真正的词间空白，否则片段里全是「报 错 了」。 */
export function desegment(s: string): string {
  return s
    .replace(
      /(?<=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g,
      "",
    )
    .replace(/\s{2,}/g, " ")
    .trim();
}

const DEFAULT_LIMIT = 20;

function toHit(r: Row): SearchHit {
  return {
    turnId: Number(r.turn_id),
    sessionId: r.session_id,
    shortId: r.short_id == null ? undefined : Number(r.short_id),
    label: r.label ?? undefined,
    startedAt: Number(r.started_at),
    status: r.status,
    agent: r.agent,
    snippet: desegment(String(r.snippet ?? "")),
  };
}

function runFts(
  store: HistoryStore,
  expr: string,
  opts: SearchOptions,
  limit: number,
): SearchHit[] {
  const where = ["chat_fts MATCH ?"];
  const params: Array<string | number | null> = [expr];
  if (opts.userId) {
    where.push("t.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.sessionId) {
    where.push("t.session_id = ?");
    params.push(opts.sessionId);
  }
  if (opts.days && opts.days > 0) {
    where.push("t.started_at >= ?");
    params.push((opts.now ?? Date.now()) - opts.days * 86_400_000);
  }
  params.push(limit);
  const rows = store.query<Row>(
    `SELECT t.id AS turn_id, t.session_id, t.started_at, t.status, t.agent, t.input_text, s.short_id, s.label,
            snippet(chat_fts, 0, '[', ']', '…', 12) AS snippet
       FROM chat_fts JOIN chat_turns t ON t.id = chat_fts.turn_id
       LEFT JOIN chat_sessions s ON s.session_id = t.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.started_at DESC LIMIT ?`,
    ...params,
  );
  return rows.map(toHit);
}

/** LIKE 兜底：只在短窗口内允许；窗口超限时自动收窄到 `LIKE_FALLBACK_MAX_DAYS` 并如实报告。 */
function runLike(
  store: HistoryStore,
  raw: string,
  opts: SearchOptions,
  limit: number,
): SearchResult {
  const pattern = likePattern(raw);
  if (!pattern) return { mode: "none", hits: [], note: "关键词里没有可检索的字符。" };
  const days = opts.days && opts.days > 0 ? opts.days : undefined;
  // 实际扫描窗口＝用户要求的天数，但绝不超过 LIKE 兜底允许的上限；超限就自报“被收窄”。
  const effectiveDays = Math.min(days ?? LIKE_FALLBACK_MAX_DAYS, LIKE_FALLBACK_MAX_DAYS);
  const narrowed = days === undefined || days > LIKE_FALLBACK_MAX_DAYS;
  const where = ["(t.input_text LIKE ? OR t.sent_text LIKE ?)"];
  const params: Array<string | number | null> = [pattern, pattern];
  if (opts.userId) {
    where.push("t.user_id = ?");
    params.push(opts.userId);
  }
  if (opts.sessionId) {
    where.push("t.session_id = ?");
    params.push(opts.sessionId);
  }
  where.push("t.started_at >= ?");
  params.push((opts.now ?? Date.now()) - effectiveDays * 86_400_000);
  params.push(limit);
  const rows = store.query<Row>(
    `SELECT t.id AS turn_id, t.session_id, t.started_at, t.status, t.agent, t.input_text, t.sent_text, s.short_id, s.label
       FROM chat_turns t LEFT JOIN chat_sessions s ON s.session_id = t.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.started_at DESC LIMIT ?`,
    ...params,
  );
  return {
    mode: "like",
    degraded: "like",
    scannedDays: effectiveDays,
    note: narrowed
      ? `没有命中，已改为逐条比对最近 ${effectiveDays} 天（更早的记录请加长关键词或开启模糊）。`
      : "没有命中，已改为逐条比对（只看最近几天，不扫全库）。",
    hits: rows.map((r) =>
      toHit({
        ...r,
        snippet:
          String(r.input_text ?? "").slice(0, 80) +
          (r.sent_text ? ` … ${String(r.sent_text).slice(0, 80)}` : ""),
      }),
    ),
  };
}

/** 主入口：短语 → （零命中且允许时）NEAR → LIKE。 */
export function searchTurns(store: HistoryStore, opts: SearchOptions): SearchResult {
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), 200);
  const phrase = buildMatchExpr(opts.query, { fuzzy: false });
  if (!phrase.expr) return { mode: "none", hits: [], note: "关键词为空，没有可检索的内容。" };

  let raw = opts.query;
  // 用户勾了模糊：直接 NEAR，不先跑短语（少一次查询，也避免「短语命中了几条就看不到模糊的更多条」）。
  if (!opts.fuzzy) {
    try {
      const hits = runFts(store, phrase.expr, opts, limit);
      if (hits.length > 0) return { mode: "phrase", hits };
    } catch (e) {
      // FTS 语法/损坏：交给 LIKE 兜底，绝不让搜索把进程带崩。
      return {
        ...runLike(store, raw, opts, limit),
        note: `全文索引不可用（${(e as Error).message}）。`,
      };
    }
  }
  const near = buildMatchExpr(raw, { fuzzy: true });
  if (near.expr) {
    try {
      const hits = runFts(store, near.expr, opts, limit);
      if (hits.length > 0) return { mode: "near", hits };
    } catch {
      /* 落到 LIKE */
    }
  }
  raw = opts.query;
  return runLike(store, raw, opts, limit);
}
