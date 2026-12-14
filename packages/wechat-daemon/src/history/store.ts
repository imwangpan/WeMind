/**
 * 聊天记录的**存储层**：建表、迁移、读写（无业务判断）。
 *
 * 为什么用 SQLite 而不是 JSON：聊天记录只增不减、还要按时间/会话/关键词查，JSON 得整表读写，
 * 且崩溃时半截文件就废了；SQLite 支持事务、按行更新、WAL 下读写互不阻塞，单文件还能直接拷走浏览。
 * 为什么用 `node:sqlite`：Node 24 内置，零依赖，失败模式比 better-sqlite3 的原生编译少得多。
 *
 * 一致性约定：`chat_events` 按 `turn_id` 外键级联删除，所以删回合一条 DELETE 就够，不必逐表扫描。
 */

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

/** 当前 schema 版本；升版必须在 `migrate()` 里补一条 from→to 的迁移。 */
export const HISTORY_SCHEMA_VERSION = 1;

/** 会话短编号的起点：4 位数字好读好敲，8000 起留出视觉区分度（不像时间戳也不像任务号）。 */
export const SHORT_ID_BASE = 8000;

/** 没接上 ACP 会话时的兜底会话 id 前缀（用户输入仍要留档，不能因为连不上大脑就丢）。 */
export const UNBOUND_PREFIX = "unbound:";

export type TurnStatus = "running" | "ok" | "failed" | "stopped" | "interrupted";

export type SessionRow = {
  sessionId: string;
  shortId: number;
  label?: string;
  userId: string;
  agent: string;
  title?: string;
  createdAt: number;
  lastUsedAt: number;
};

export type TurnRow = {
  sessionId: string;
  userId: string;
  /** brain = 微信里的直接对话；task = 远程任务回合。 */
  kind: "brain" | "task";
  origin?: string;
  agent: string;
  model?: string;
  sessionRef?: string;
  taskId?: number;
  status: TurnStatus;
  error?: string;
  inputText: string;
  injected?: string;
  attachments?: unknown;
  quote?: unknown;
  startedAt: number;
  promptChars?: number;
};

export type TurnFinalize = {
  sessionId?: string;
  agent?: string;
  model?: string;
  sessionRef?: string;
  status: TurnStatus;
  error?: string;
  /** 收尾时补写「拼给大脑的提示」：附件下载阶段就建行，那时还不知道注入了什么。 */
  injected?: string;
  sentText?: string;
  outMedia?: number;
  usageUsed?: number;
  usageSize?: number;
  endedAt: number;
  durationMs?: number;
  answerChars?: number;
  attempts?: number;
};

export type EventRow = {
  seq: number;
  at: number;
  type: string;
  toolId?: string;
  text?: string;
  detail?: string;
};

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id TEXT PRIMARY KEY,
  short_id INTEGER NOT NULL,
  label TEXT,
  user_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_sessions_user_short ON chat_sessions(user_id, short_id);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_used ON chat_sessions(user_id, last_used_at);

CREATE TABLE IF NOT EXISTS chat_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES chat_sessions(session_id),
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT,
  agent TEXT NOT NULL,
  model TEXT,
  session_ref TEXT,
  task_id INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  input_text TEXT,
  injected TEXT,
  attachments TEXT,
  quote TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  prompt_chars INTEGER,
  answer_chars INTEGER,
  sent_text TEXT,
  out_media INTEGER,
  usage_used INTEGER,
  usage_size INTEGER,
  attempts INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chat_turns_started ON chat_turns(started_at);
CREATE INDEX IF NOT EXISTS idx_chat_turns_session ON chat_turns(session_id, started_at);
CREATE INDEX IF NOT EXISTS idx_chat_turns_status ON chat_turns(status);

CREATE TABLE IF NOT EXISTS chat_events (
  turn_id INTEGER NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  tool_id TEXT,
  text TEXT,
  detail TEXT,
  PRIMARY KEY (turn_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_chat_events_at ON chat_events(at);

CREATE VIRTUAL TABLE IF NOT EXISTS chat_fts USING fts5(
  text,
  turn_id UNINDEXED,
  session_id UNINDEXED,
  tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS chat_history_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** 一期 schema 全量建表；后续升版在这里按 `from → to` 追加。 */
function migrate(db: DatabaseSync, now: number): { version: number; problem?: string } {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const from = Number(row?.user_version ?? 0);
  if (from > HISTORY_SCHEMA_VERSION) {
    // 老代码读新版库：只读降级，**绝不能**按旧口径改写新数据。
    return {
      version: from,
      problem: `记录库 schema 版本 ${from} 高于本程序支持的 ${HISTORY_SCHEMA_VERSION}`,
    };
  }
  if (from < 1) {
    db.exec(SCHEMA_V1);
    db.prepare("INSERT OR IGNORE INTO chat_history_meta(key, value) VALUES('created_at', ?)").run(
      String(now),
    );
  }
  if (from !== HISTORY_SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${HISTORY_SCHEMA_VERSION}`);
  return { version: HISTORY_SCHEMA_VERSION };
}

/** 记录库文件路径：`<账号>/chat-history/chat.db`（与 WAL/SHM 一起待在同一个目录里，方便整体备份或删掉）。 */
export function historyDbPath(dir: string): string {
  return path.join(dir, "chat-history", "chat.db");
}

export class HistoryStore {
  readonly path: string;
  /** 非空表示只读降级原因：上层据此关掉写入但保留浏览能力。 */
  readonly problem?: string;
  private readonly db: DatabaseSync;
  private readonly stmts = new Map<string, StatementSync>();
  private closed = false;

  constructor(dbPath: string, now: number = Date.now(), opts: { readOnly?: boolean } = {}) {
    this.path = dbPath;
    if (opts.readOnly) {
      // 只读浏览（导出/搜索）：不建目录、不设 WAL、不迁移——CLI 看记录绝不能顺手改库。
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA query_only = ON");
      return;
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    // busy_timeout 必须先于 WAL：设 journal_mode 时也要抢锁，超时会直接抛 SQLITE_BUSY。
    this.db.exec("PRAGMA busy_timeout = 5000");
    // WAL：读（导出/搜索）不被写阻塞。
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    // 增量回收：按体积清理后文件才真的变小。必须在建表之前设，否则要先整库 VACUUM 才生效。
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    const r = migrate(this.db, now);
    if (r.problem) this.problem = r.problem;
  }

  private stmt(sql: string) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  /** 每写一条就 `fsync` 太贵，这里用显式事务包批量；事务失败整批回滚，不留半行。 */
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* 回滚失败时保留原始错误，避免掩盖根因 */
      }
      throw e;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmts.clear();
    try {
      this.db.close();
    } catch {
      /* 关闭失败不影响退出 */
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  // ---- 会话 ----------------------------------------------------------------

  /** 分配该用户的会话短编号：取当前最大值 +1；并发写只有主进程一条，不必加锁。 */
  private allocateShortId(userId: string): number {
    const row = this.stmt("SELECT MAX(short_id) AS m FROM chat_sessions WHERE user_id = ?").get(
      userId,
    ) as { m?: number | null } | undefined;
    const max = Number(row?.m ?? 0);
    return max >= SHORT_ID_BASE ? max + 1 : SHORT_ID_BASE;
  }

  /** 兜底会话（`unbound:<userId>`）用 0 号，避免占用真实会话的编号区间。 */
  ensureUnboundSession(userId: string, now: number): string {
    const sessionId = `${UNBOUND_PREFIX}${userId}`;
    const exists = this.stmt("SELECT 1 AS x FROM chat_sessions WHERE session_id = ?").get(
      sessionId,
    );
    if (!exists) {
      this.stmt(
        "INSERT OR IGNORE INTO chat_sessions(session_id, short_id, label, user_id, agent, title, created_at, last_used_at) VALUES(?, 0, ?, ?, ?, NULL, ?, ?)",
      ).run(sessionId, "未接上会话", userId, "brain", now, now);
    }
    return sessionId;
  }

  /** 会话登记：不存在就建（顺带分配短编号），存在就刷新标签/标题/最近使用时间。 */
  upsertSession(row: Omit<SessionRow, "shortId">): void {
    // 分配短编号和插入必须同一个写事务：崩溃在两者之间会留下永远占位的编号。
    this.tx(() => this.upsertSessionInTx(row));
  }

  private upsertSessionInTx(row: Omit<SessionRow, "shortId">): void {
    const shortId = this.allocateShortIdFor(row.userId, row.sessionId);
    const args: SQLInputValue[] = [
      row.sessionId,
      shortId,
      row.label ?? null,
      row.userId,
      row.agent,
      row.title ?? null,
      row.createdAt,
      row.lastUsedAt,
    ];
    this.stmt(
      `INSERT INTO chat_sessions(session_id, short_id, label, user_id, agent, title, created_at, last_used_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         label = COALESCE(excluded.label, chat_sessions.label),
         title = COALESCE(excluded.title, chat_sessions.title),
         agent = excluded.agent,
         last_used_at = MAX(chat_sessions.last_used_at, excluded.last_used_at)`,
    ).run(...args);
  }

  private allocateShortIdFor(userId: string, sessionId: string): number {
    const row = this.stmt("SELECT short_id FROM chat_sessions WHERE session_id = ?").get(
      sessionId,
    ) as { short_id?: number } | undefined;
    if (row?.short_id !== undefined) return Number(row.short_id);
    return sessionId.startsWith(UNBOUND_PREFIX) ? 0 : this.allocateShortId(userId);
  }

  shortIdOf(sessionId: string): number | undefined {
    const row = this.stmt("SELECT short_id FROM chat_sessions WHERE session_id = ?").get(
      sessionId,
    ) as { short_id?: number } | undefined;
    return row?.short_id === undefined ? undefined : Number(row.short_id);
  }

  sessionIdByShortId(userId: string, shortId: number): string | undefined {
    const row = this.stmt(
      "SELECT session_id FROM chat_sessions WHERE user_id = ? AND short_id = ?",
    ).get(userId, shortId) as { session_id?: string } | undefined;
    return row?.session_id;
  }

  // ---- 回合 ----------------------------------------------------------------

  insertTurn(row: TurnRow): number {
    const res = this.stmt(
      `INSERT INTO chat_turns(session_id, user_id, kind, origin, agent, model, session_ref, task_id, status, error,
        input_text, injected, attachments, quote, started_at, prompt_chars)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.sessionId,
      row.userId,
      row.kind,
      row.origin ?? null,
      row.agent,
      row.model ?? null,
      row.sessionRef ?? null,
      row.taskId ?? null,
      row.status,
      row.error ?? null,
      row.inputText,
      row.injected ?? null,
      row.attachments === undefined ? null : JSON.stringify(row.attachments),
      row.quote === undefined ? null : JSON.stringify(row.quote),
      row.startedAt,
      row.promptChars ?? null,
    );
    return Number(res.lastInsertRowid);
  }

  /** 回合收尾：一次 UPDATE 补齐输出侧字段，避免「先写后跑」留下半行需要再扫表。 */
  finalizeTurn(id: number, patch: TurnFinalize): void {
    this.stmt(
      `UPDATE chat_turns SET
         session_id = COALESCE(?, session_id),
         agent = COALESCE(?, agent),
         model = COALESCE(?, model),
         session_ref = COALESCE(?, session_ref),
         status = ?, error = ?, injected = COALESCE(?, injected),
         sent_text = COALESCE(?, sent_text), out_media = COALESCE(?, out_media),
         usage_used = COALESCE(?, usage_used), usage_size = COALESCE(?, usage_size),
         ended_at = ?, duration_ms = COALESCE(?, duration_ms), answer_chars = COALESCE(?, answer_chars),
         attempts = COALESCE(?, attempts)
       WHERE id = ?`,
    ).run(
      patch.sessionId ?? null,
      patch.agent ?? null,
      patch.model ?? null,
      patch.sessionRef ?? null,
      patch.status,
      patch.error ?? null,
      patch.injected ?? null,
      patch.sentText ?? null,
      patch.outMedia ?? null,
      patch.usageUsed ?? null,
      patch.usageSize ?? null,
      patch.endedAt,
      patch.durationMs ?? null,
      patch.answerChars ?? null,
      patch.attempts ?? null,
      id,
    );
  }

  insertEvents(turnId: number, rows: EventRow[]): void {
    if (rows.length === 0) return;
    // 不用 OR REPLACE：seq 撞车说明重放/并发写坏了，覆盖会静默改掉已有事件；忽略重复才是幂等重试。
    const st = this.stmt(
      "INSERT INTO chat_events(turn_id, seq, at, type, tool_id, text, detail) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(turn_id, seq) DO NOTHING",
    );
    this.tx(() => {
      for (const e of rows)
        st.run(turnId, e.seq, e.at, e.type, e.toolId ?? null, e.text ?? null, e.detail ?? null);
    });
  }

  /** 成品回答入检索表（一条回合一行，不做事件级索引，否则库体积翻几倍）。 */
  insertSearchRow(turnId: number, sessionId: string, text: string): void {
    // 回合可能刚被保留策略删掉：没有对应回合时不写检索行，免得留下永远 join 不上的孤儿。
    if (!this.stmt("SELECT 1 AS x FROM chat_turns WHERE id = ?").get(turnId)) return;
    this.stmt("INSERT INTO chat_fts(text, turn_id, session_id) VALUES(?, ?, ?)").run(
      text,
      turnId,
      sessionId,
    );
  }

  /** 进程重启时的崩溃恢复：上次没走完的 running 一律标 interrupted，不猜结果。 */
  sweepRunningTurns(now: number): number {
    const res = this.stmt(
      "UPDATE chat_turns SET status = 'interrupted', error = COALESCE(error, '进程重启，回合未走完'), ended_at = COALESCE(ended_at, ?) WHERE status = 'running'",
    ).run(now);
    return Number(res.changes ?? 0);
  }

  // ---- 清理 ----------------------------------------------------------------

  /** 到期删除：事件靠外键级联；检索行按 turn_id 先删（虚拟表不支持外键）。 */
  deleteTurnsBefore(cutoffMs: number): { turns: number; events: number } {
    return this.tx(() => {
      // 进行中的回合不能删：先删它，收尾时 UPDATE 找不到行，后续事件还会撞外键把整库写入拖死。
      const ids = this.stmt(
        "SELECT id FROM chat_turns WHERE started_at < ? AND status <> 'running'",
      ).all(cutoffMs) as Array<{ id: number }>;
      if (ids.length === 0) return { turns: 0, events: 0 };
      const delFts = this.stmt("DELETE FROM chat_fts WHERE turn_id = ?");
      const delTurn = this.stmt("DELETE FROM chat_turns WHERE id = ?");
      const countEvents = this.stmt("SELECT COUNT(*) AS n FROM chat_events WHERE turn_id = ?");
      let events = 0;
      for (const { id } of ids) {
        events += Number((countEvents.get(id) as { n: number } | undefined)?.n ?? 0);
        delFts.run(id);
        delTurn.run(id);
      }
      this.stmt(
        "DELETE FROM chat_sessions WHERE last_used_at < ? AND session_id NOT LIKE ? AND session_id NOT IN (SELECT DISTINCT session_id FROM chat_turns)",
      ).run(cutoffMs, `${UNBOUND_PREFIX}%`);
      return { turns: ids.length, events };
    });
  }

  /**
   * 超限时按「最旧优先」删，直到预估体积低于预算。
   * 估算=文件字节 + 每次删除后重算（WAL 与 freelist 在 VACUUM 前不会缩小，所以同时报「删了多少」，
   * 由上层在超出明显时触发 incremental_vacuum）。
   */
  deleteOldestTurns(limit: number): { turns: number; events: number } {
    return this.tx(() => {
      const ids = this.stmt(
        "SELECT id FROM chat_turns WHERE status <> 'running' ORDER BY started_at ASC, id ASC LIMIT ?",
      ).all(limit) as Array<{ id: number }>;
      if (ids.length === 0) return { turns: 0, events: 0 };
      const delFts = this.stmt("DELETE FROM chat_fts WHERE turn_id = ?");
      const delTurn = this.stmt("DELETE FROM chat_turns WHERE id = ?");
      const countEvents = this.stmt("SELECT COUNT(*) AS n FROM chat_events WHERE turn_id = ?");
      let events = 0;
      for (const { id } of ids) {
        // 级联删除不计入 changes()，事件数只能先数再删。
        events += Number((countEvents.get(id) as { n: number } | undefined)?.n ?? 0);
        delFts.run(id);
        delTurn.run(id);
      }
      this.stmt(
        "DELETE FROM chat_sessions WHERE session_id NOT IN (SELECT DISTINCT session_id FROM chat_turns) AND session_id NOT LIKE ?",
      ).run(`${UNBOUND_PREFIX}%`);
      return { turns: ids.length, events };
    });
  }

  /** 库里最早一条回合的时间；空库返回 undefined。 */
  oldestTurnAt(): number | undefined {
    const row = this.stmt("SELECT MIN(started_at) AS t FROM chat_turns").get() as
      | { t?: number | null }
      | undefined;
    return row?.t == null ? undefined : Number(row.t);
  }

  countTurns(): number {
    const row = this.stmt("SELECT COUNT(*) AS n FROM chat_turns").get() as
      | { n?: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  countTurnsBefore(cutoffMs: number): number {
    const row = this.stmt("SELECT COUNT(*) AS n FROM chat_turns WHERE started_at < ?").get(
      cutoffMs,
    ) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** 删完数据后回收空闲页，让文件真的变小；非破坏性（undefined 表示自动）。 */
  vacuum(): void {
    try {
      // auto_vacuum=2（增量）时用 incremental_vacuum，不锁全库；老库没开增量才退回整库 VACUUM。
      const mode = Number(
        (this.stmt("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | undefined)
          ?.auto_vacuum ?? 0,
      );
      this.db.exec(mode === 2 ? "PRAGMA incremental_vacuum" : "VACUUM");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* VACUUM 失败只是文件没缩小，不影响正确性 */
    }
  }

  /** 只读浏览用：给导出/搜索模块一个可执行 SQL 的入口。 */
  query<T = Record<string, unknown>>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  metaGet(key: string): string | undefined {
    const row = this.stmt("SELECT value FROM chat_history_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return row?.value;
  }

  metaSet(key: string, value: string): void {
    this.stmt(
      "INSERT INTO chat_history_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }
}
