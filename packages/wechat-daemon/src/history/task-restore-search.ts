/**
 * 已结束任务候选检索：直接从聊天记录库（`chat.db`）里找「曾经存在、现在不在 tasks.json」的任务。
 *
 * 为什么读聊天记录而不是另建归档：
 *  - 每条任务的回合本来就会写 `chat_turns`（kind='task'、task_id、session_ref、agent、输入/输出），
 *    `session_id` 是真实 ACP 会话编号，恢复会话所需的信息已经在这里；
 *  - 结束任务后 tasks.json 不再保留记录，但聊天记录还在（受历史保留策略约束），
 *    因此「旧任务」天然可以按关键词、编号、agent、时间找回来。
 *
 * 这里只做只读检索与打分，不打开写事务；库不存在时由调用方处理。
 */

import type { HistoryStore } from "./store.js";

export type EndedTaskCandidate = {
  taskId: number;
  sessionId: string;
  agent: string;
  origin?: string;
  sessionRef?: string;
  title?: string;
  /** 最早一条用户输入（最能代表任务目标）；没有时退到最近一条输入。 */
  summary: string;
  /** 最近一条回合的用户输入或助手输出片段，用于帮助辨认。 */
  snippet: string;
  startedAt: number;
  lastAt: number;
  turns: number;
};

export type EndedTaskSearchOptions = {
  userId: string;
  /** 空/未传 = 列出最近结束的任务。 */
  query?: string;
  /** 当前仍在任务表里的编号：这些不是「已结束」，不能作为候选。 */
  activeTaskIds?: Iterable<number>;
  limit?: number;
};

export type EndedTaskSearchResult = {
  candidates: EndedTaskCandidate[];
  /** 命中总数（未截断），用于提示「还有更多」。 */
  total: number;
  query: string;
};

type Row = {
  task_id: number;
  session_id: string;
  agent: string;
  origin?: string | null;
  session_ref?: string | null;
  input_text?: string | null;
  sent_text?: string | null;
  started_at: number;
  first_started_at?: number | null;
  turns: number;
  title?: string | null;
  first_input?: string | null;
};

const DEFAULT_LIMIT = 8;

function textOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function normalize(s: string): string {
  return s.toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
}

function bigrams(s: string): string[] {
  const chars = [...s];
  if (chars.length <= 1) return chars.length ? [chars[0]!] : [];
  const out: string[] = [];
  for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i]! + chars[i + 1]!);
  return out;
}

/** 打分：整词命中 > 部分字词命中；完全不相干返回 0。 */
function scoreCandidate(candidate: EndedTaskCandidate, rawQuery: string): number {
  const q = normalize(rawQuery);
  if (!q) return 1;
  const hay = normalize(
    [
      `#${candidate.taskId}`,
      candidate.agent,
      candidate.title ?? "",
      candidate.summary,
      candidate.snippet,
      candidate.sessionRef ?? "",
    ].join(" "),
  );
  const tokens = q.split(/\s+/).filter(Boolean);
  let matched = 0;
  let exactTokens = 0;
  for (const token of tokens) {
    const idMatch = /^#(\d+)$/.exec(token);
    if (idMatch) {
      if (`#${candidate.taskId}` === token) {
        matched += 1;
        exactTokens += 1;
      }
      continue;
    }
    if (hay.includes(token)) {
      matched += 1;
      exactTokens += 1;
      continue;
    }
    const grams = bigrams(token);
    if (!grams.length) continue;
    const hit = grams.filter((g) => hay.includes(g)).length;
    const ratio = hit / grams.length;
    // 至少覆盖三分之一的双字片段，避免「只中一个字」把无关任务全捞出来。
    if (ratio >= 1 / 3) matched += ratio * 0.8;
  }
  if (matched <= 0) return 0;
  let score = matched / tokens.length + exactTokens * 0.5;
  if (!/^#\d+$/.test(q) && hay.includes(q)) score += 1;
  return score;
}

/**
 * 查候选：按 task_id 聚合，取每个任务最近一条有 session_id 的回合，
 * 并取最早一条用户输入作为任务摘要。
 */
type CandidateFilter = {
  taskId?: number;
  /** 关键词先在 SQL 里粗筛（原词 + 双字片段，任一命中即可），避免把整库所有任务都拉进内存。 */
  query?: string;
  limit?: number;
};

/** 查候选：按 task_id 聚合，取每个任务最近一条有 session_id 的回合，并取最早一条用户输入作为任务摘要。 */
function loadCandidates(
  store: HistoryStore,
  userId: string,
  filter: CandidateFilter = {},
): EndedTaskCandidate[] {
  const params: Array<string | number> = [userId];
  let extra = "";
  if (filter.taskId !== undefined) {
    extra += " AND t.task_id = ?";
    params.push(filter.taskId);
  }
  const q = filter.query?.trim();
  if (q) {
    const patterns = new Set<string>();
    for (const token of normalize(q).split(/\s+/).filter(Boolean)) {
      patterns.add(token);
      for (const g of bigrams(token)) patterns.add(g);
    }
    if (patterns.size) {
      const clauses: string[] = [];
      for (const p of patterns) {
        const like = `%${p.replace(/[\\%_]/g, "\\$&")}%`;
        clauses.push(
          "(LOWER(COALESCE(t.input_text,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(t.sent_text,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(t.agent,'')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(t.session_ref,'')) LIKE ? ESCAPE '\\')",
        );
        params.push(like, like, like, like);
      }
      extra += ` AND (${clauses.join(" OR ")})`;
    }
  }
  const limit = filter.limit ? ` LIMIT ${Math.max(1, Math.floor(filter.limit))}` : "";
  const rows = store.query<Row>(
    `WITH ranked AS (
       SELECT t.id, t.task_id, t.session_id, t.user_id, t.origin, t.agent, t.session_ref,
              t.input_text, t.sent_text, t.started_at,
              ROW_NUMBER() OVER (
                PARTITION BY t.task_id ORDER BY t.started_at DESC, t.id DESC
              ) AS rn,
              COUNT(*) OVER (PARTITION BY t.task_id) AS turns,
              MIN(t.started_at) OVER (PARTITION BY t.task_id) AS first_started_at
         FROM chat_turns t
        WHERE t.user_id = ?
          AND t.kind = 'task'
          AND t.task_id IS NOT NULL
          AND t.session_id IS NOT NULL
          AND t.session_id <> ''${extra}
     )
     SELECT r.task_id, r.session_id, r.agent, r.origin, r.session_ref,
            r.input_text, r.sent_text, r.started_at, r.first_started_at, r.turns,
            s.title,
            (SELECT x.input_text
               FROM chat_turns x
              WHERE x.user_id = r.user_id
                AND x.kind = 'task'
                AND x.task_id = r.task_id
                AND x.input_text IS NOT NULL
                AND x.input_text <> ''
              ORDER BY x.started_at ASC, x.id ASC
              LIMIT 1) AS first_input
       FROM ranked r
       LEFT JOIN chat_sessions s ON s.session_id = r.session_id
      WHERE r.rn = 1
      ORDER BY r.started_at DESC${limit}`,
    ...params,
  );
  return rows.map((r) => {
    const latestInput = textOf(r.input_text);
    const latestOutput = textOf(r.sent_text);
    const summary = textOf(r.first_input) || latestInput || textOf(r.title) || `任务 #${r.task_id}`;
    const snippet = latestOutput || latestInput || summary;
    const out: EndedTaskCandidate = {
      taskId: Number(r.task_id),
      sessionId: r.session_id,
      agent: r.agent || "worker",
      summary,
      snippet,
      startedAt: Number(r.first_started_at ?? r.started_at) || 0,
      lastAt: Number(r.started_at) || 0,
      turns: Number(r.turns) || 0,
    };
    if (r.origin) out.origin = r.origin;
    if (r.session_ref) out.sessionRef = r.session_ref;
    if (r.title) out.title = r.title;
    return out;
  });
}

export function searchEndedTasks(
  store: HistoryStore,
  opts: EndedTaskSearchOptions,
): EndedTaskSearchResult {
  const active = new Set<number>();
  if (opts.activeTaskIds) for (const id of opts.activeTaskIds) active.add(Number(id));
  const query = (opts.query ?? "").trim();
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), 30);
  const idOnly = /^#?(\d+)$/.exec(query);
  if (idOnly) {
    const id = Number(idOnly[1]);
    const found = Number.isSafeInteger(id) ? findEndedTaskById(store, opts.userId, id) : undefined;
    const all = found && !active.has(found.taskId) ? [found] : [];
    return { candidates: all, total: all.length, query };
  }
  const all = loadCandidates(store, opts.userId, query ? { query } : {}).filter(
    (c) => !active.has(c.taskId),
  );
  if (!query) {
    return {
      candidates: all.slice(0, limit),
      total: all.length,
      query,
    };
  }
  const scored = all
    .map((c) => ({ c, score: scoreCandidate(c, query) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.c.lastAt - a.c.lastAt);
  return {
    candidates: scored.slice(0, limit).map((x) => x.c),
    total: scored.length,
    query,
  };
}

/** 按编号找一条已结束任务（精确匹配；仍在任务表里的由调用方先挡掉）。 */
export function findEndedTaskById(
  store: HistoryStore,
  userId: string,
  taskId: number,
): EndedTaskCandidate | undefined {
  return loadCandidates(store, userId, { taskId, limit: 1 })[0];
}
