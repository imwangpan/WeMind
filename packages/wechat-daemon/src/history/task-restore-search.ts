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
  all_text?: string | null;
};

type LoadedCandidate = {
  candidate: EndedTaskCandidate;
  /** 所有回合的文本拼接，只用于 JS 打分，不暴露到候选对象上。 */
  searchText: string;
};

const DEFAULT_LIMIT = 8;
/** 关键词粗筛最多先选这么多任务再做精细打分；防止常见词把整库候选都拉进内存。 */
const MAX_KEYWORD_CANDIDATES = 400;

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
function scoreCandidate(candidate: EndedTaskCandidate, rawQuery: string, searchText = ""): number {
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
      searchText,
    ].join(" "),
  );
  const tokens = q.split(/\s+/).filter(Boolean);
  let matched = 0;
  let exactTokens = 0;
  for (const token of tokens) {
    const idMatch = /^[#＃](\d+)$/.exec(token);
    if (idMatch) {
      if (`#${candidate.taskId}` === `#${idMatch[1]}`) {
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
  if (!/^[#＃]\d+$/.test(q) && hay.includes(q)) score += 1;
  return score;
}

function activeClause(active: Set<number>): { sql: string; params: number[] } {
  if (!active.size) return { sql: "", params: [] };
  const ids = [...active];
  return {
    sql: ` AND t.task_id NOT IN (${ids.map(() => "?").join(",")})`,
    params: ids,
  };
}

/** 按 task_id 集合聚合：统计完整回合、取最早输入和最近一条有会话的回合。 */
function loadCandidatesByTaskIds(
  store: HistoryStore,
  userId: string,
  rawTaskIds: number[],
): LoadedCandidate[] {
  const taskIds = [...new Set(rawTaskIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!taskIds.length) return [];
  const placeholders = taskIds.map(() => "?").join(",");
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
          AND t.session_id <> ''
          AND t.task_id IN (${placeholders})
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
              LIMIT 1) AS first_input,
            (SELECT GROUP_CONCAT(COALESCE(x.input_text,'') || ' ' || COALESCE(x.sent_text,''), ' ')
               FROM chat_turns x
              WHERE x.user_id = r.user_id
                AND x.kind = 'task'
                AND x.task_id = r.task_id) AS all_text
       FROM ranked r
       LEFT JOIN chat_sessions s ON s.session_id = r.session_id
      WHERE r.rn = 1
      ORDER BY r.started_at DESC, r.task_id DESC`,
    userId,
    ...taskIds,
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
    return { candidate: out, searchText: textOf(r.all_text) };
  });
}

function countEndedCandidates(store: HistoryStore, userId: string, active: Set<number>): number {
  const filter = activeClause(active);
  const rows = store.query<{ n: number }>(
    `SELECT COUNT(DISTINCT t.task_id) AS n
       FROM chat_turns t
      WHERE t.user_id = ?
        AND t.kind = 'task'
        AND t.task_id IS NOT NULL
        AND t.session_id IS NOT NULL
        AND t.session_id <> ''${filter.sql}`,
    userId,
    ...filter.params,
  );
  return Number(rows[0]?.n) || 0;
}

/** 无关键词：按各任务最近回合时间在 SQL 里排序并下推 limit，只对选中的任务做完整聚合。 */
function listRecentCandidates(
  store: HistoryStore,
  userId: string,
  active: Set<number>,
  limit: number,
): EndedTaskCandidate[] {
  const filter = activeClause(active);
  const rows = store.query<{ task_id: number }>(
    `SELECT t.task_id, MAX(t.started_at) AS last_at
       FROM chat_turns t
      WHERE t.user_id = ?
        AND t.kind = 'task'
        AND t.task_id IS NOT NULL
        AND t.session_id IS NOT NULL
        AND t.session_id <> ''${filter.sql}
      GROUP BY t.task_id
      ORDER BY last_at DESC, t.task_id DESC
      LIMIT ?`,
    userId,
    ...filter.params,
    limit,
  );
  return loadCandidatesByTaskIds(
    store,
    userId,
    rows.map((r) => Number(r.task_id)),
  ).map((x) => x.candidate);
}

/**
 * 关键词粗筛：先在 SQL 里用「原词 + 双字片段」找命中的 task_id（含 chat_sessions.title），
 * 只取最近的一小批候选，再对选中的任务做完整回合聚合和 JS 精细打分。
 * 这样排名用的 turns/startedAt/lastAt/snippet 仍来自整条任务，不会被 WHERE 截成命中回合。
 */
function listMatchingTaskIds(
  store: HistoryStore,
  userId: string,
  query: string,
  active: Set<number>,
): number[] {
  const patterns = new Set<string>();
  for (const token of normalize(query).split(/\s+/).filter(Boolean)) {
    patterns.add(token);
    for (const g of bigrams(token)) patterns.add(g);
  }
  if (!patterns.size) return [];
  const filter = activeClause(active);
  const likeParams: string[] = [];
  const clauses: string[] = [];
  for (const p of patterns) {
    const like = `%${p.replace(/[\\%_]/g, "\\$&")}%`;
    clauses.push(
      `(LOWER(COALESCE(t.input_text,'')) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(t.sent_text,'')) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(t.agent,'')) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(t.session_ref,'')) LIKE ? ESCAPE '\\'
        OR LOWER(COALESCE(s.title,'')) LIKE ? ESCAPE '\\')`,
    );
    for (let i = 0; i < 5; i += 1) likeParams.push(like);
  }
  const rows = store.query<{ task_id: number }>(
    `SELECT t.task_id, MAX(t.started_at) AS last_at
       FROM chat_turns t
       LEFT JOIN chat_sessions s ON s.session_id = t.session_id
      WHERE t.user_id = ?
        AND t.kind = 'task'
        AND t.task_id IS NOT NULL
        AND t.session_id IS NOT NULL
        AND t.session_id <> ''${filter.sql}
        AND (${clauses.join(" OR ")})
      GROUP BY t.task_id
      ORDER BY last_at DESC, t.task_id DESC
      LIMIT ?`,
    userId,
    ...filter.params,
    ...likeParams,
    MAX_KEYWORD_CANDIDATES,
  );
  return rows.map((r) => Number(r.task_id));
}

export function searchEndedTasks(
  store: HistoryStore,
  opts: EndedTaskSearchOptions,
): EndedTaskSearchResult {
  const active = new Set<number>();
  if (opts.activeTaskIds) for (const id of opts.activeTaskIds) active.add(Number(id));
  const query = (opts.query ?? "").trim();
  const limit = Math.min(Math.max(opts.limit ?? DEFAULT_LIMIT, 1), 30);
  // 只有带 # 的编号才走精确编号；裸数字（例如 2026）仍按关键词搜。
  const idOnly = /^[#＃](\d+)$/.exec(query);
  if (idOnly) {
    const id = Number(idOnly[1]);
    const found = Number.isSafeInteger(id) ? findEndedTaskById(store, opts.userId, id) : undefined;
    const all = found && !active.has(found.taskId) ? [found] : [];
    return { candidates: all, total: all.length, query };
  }
  if (!query) {
    const total = countEndedCandidates(store, opts.userId, active);
    return {
      candidates: listRecentCandidates(store, opts.userId, active, limit),
      total,
      query,
    };
  }
  const ids = listMatchingTaskIds(store, opts.userId, query, active);
  const all = loadCandidatesByTaskIds(store, opts.userId, ids);
  const scored = all
    .map((x) => ({ c: x.candidate, score: scoreCandidate(x.candidate, query, x.searchText) }))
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
  return loadCandidatesByTaskIds(store, userId, [taskId])[0]?.candidate;
}
