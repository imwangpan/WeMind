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
export const HISTORY_SCHEMA_VERSION = 3;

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
  /** 触发本回合的入站消息 ID（`WeixinMessage.message_id`，uint64 字符串）：引用查原消息用。 */
  messageId?: string;
  startedAt: number;
  promptChars?: number;
  /** 本回合一共有几条入站消息（目前恒为 1；批量合并若开启会 >1）。 */
  inboundMsgs?: number;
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

export type MessageRefDirection = "in" | "out";

/** 一条可被引用到的消息（引用反查用）。 */
export type MessageRef = {
  messageId: string;
  direction: MessageRefDirection;
  /** 来源回合；回合被保留策略删除后置 NULL，引用索引本身仍保留。 */
  turnId: number | null;
  /** 引用反查时必须能按用户隔离：不与 turn 表 join，直接冗余存一份。 */
  userId?: string;
  /** 消息正文（出站只存我们发出去的文字）。 */
  body?: string;
  /** 本条消息自己的引用结构（入站原文引用/出站引用了谁），JSON 解析后的对象。 */
  quote?: unknown;
  /** 媒体结构（JSON 解析后的对象/数组，如附件字段或 `{kind,name,path,...}`）。 */
  media?: unknown;
  createdAt: number;
};

/** 媒体引用行：消息 ID 是自压后分配的，附件消息单独占一行。 */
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

/** v2：消息 ID 索引。引用消息时服务端可能只给 svr_id，靠这张表反查原消息（入站/出站同表，direction 区分）。 */
const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS chat_message_refs (
  message_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  turn_id INTEGER NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
  body TEXT,
  media TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, direction, turn_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_turn ON chat_message_refs(turn_id);
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_created ON chat_message_refs(created_at);
CREATE INDEX IF NOT EXISTS idx_chat_turns_message_id ON chat_turns(message_id);;
`;

/** v2.1：添加 user_id 列并建索引（必须分开，因为旧库可能已有同名索引但无此列）。 */
const SCHEMA_V2_USER_ID = `
ALTER TABLE chat_message_refs ADD COLUMN user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_user ON chat_message_refs(user_id);
`;

/** v3：引用索引自洽化。消息 ID 唯一、turn 可空、user_id 必填、quote/media 为 JSON 文本。 */
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS chat_message_refs_v3 (
  message_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in', 'out')),
  turn_id INTEGER REFERENCES chat_turns(id) ON DELETE SET NULL,
  user_id TEXT NOT NULL,
  body TEXT,
  quote TEXT,
  media TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, direction)
);
`;

const SCHEMA_V3_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_turn ON chat_message_refs(turn_id);
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_created ON chat_message_refs(created_at);
CREATE INDEX IF NOT EXISTS idx_chat_message_refs_user ON chat_message_refs(user_id);
`;

/** 一期 schema 全量建表；后续升版在这里按 `from → to` 追加。 */
function migrate(
  db: DatabaseSync,
  now: number,
  dbPath?: string,
): { version: number; problem?: string } {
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
  if (from < 2) {
    // v2：chat_turns 加 message_id（入站消息 ID，引用反查）；inbound_msgs 给合并批次用（目前恒 1）。
    const cols = db.prepare("PRAGMA table_info(chat_turns)").all() as Array<{ name: string }>;
    const has = (name: string) => cols.some((c) => c.name === name);
    if (!has("message_id")) db.exec("ALTER TABLE chat_turns ADD COLUMN message_id TEXT");
    if (!has("inbound_msgs")) db.exec("ALTER TABLE chat_turns ADD COLUMN inbound_msgs INTEGER");
    // 旧库（v1）没有 chat_message_refs 表，先建表再补列。
    db.exec(SCHEMA_V2);
    const refCols = db.prepare("PRAGMA table_info(chat_message_refs)").all() as Array<{
      name: string;
    }>;
    if (!refCols.some((c) => c.name === "user_id")) db.exec(SCHEMA_V2_USER_ID);
  }
  if (from < 3) {
    if (from > 0 && dbPath && fs.existsSync(dbPath)) {
      const backup = `${dbPath}.v${from}.${now}.bak`;
      db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    }
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(SCHEMA_V3);
      db.exec(`
        INSERT INTO chat_message_refs_v3(message_id, direction, turn_id, user_id, body, quote, media, created_at)
        SELECT message_id, direction,
          CASE WHEN joined_turn_id IS NULL THEN NULL ELSE turn_id END,
          COALESCE(user_id, turn_user_id, ''),
          body,
          CASE WHEN direction = 'in' THEN turn_quote ELSE NULL END,
          media,
          created_at
        FROM (
          SELECT r.*, t.id AS joined_turn_id, t.user_id AS turn_user_id, t.quote AS turn_quote,
            ROW_NUMBER() OVER (PARTITION BY r.message_id, r.direction ORDER BY r.created_at DESC, r.rowid DESC) AS rn
          FROM chat_message_refs r
          LEFT JOIN chat_turns t ON t.id = r.turn_id
        ) WHERE rn = 1
      `);
      db.exec("DROP TABLE chat_message_refs");
      db.exec("ALTER TABLE chat_message_refs_v3 RENAME TO chat_message_refs");
      db.exec(SCHEMA_V3_INDEXES);
      const fkViolations = db.prepare("PRAGMA foreign_key_check").all() as unknown[];
      if (fkViolations.length > 0) throw new Error("v3 迁移后外键检查失败");
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      db.exec("PRAGMA foreign_keys = ON");
      throw e;
    }
    db.exec("PRAGMA foreign_keys = ON");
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
    const r = migrate(this.db, now, dbPath);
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
    // 使用命名参数映射，避免位置参数顺序错误
    const params = {
      sessionId: row.sessionId,
      userId: row.userId,
      kind: row.kind,
      origin: row.origin ?? null,
      agent: row.agent,
      model: row.model ?? null,
      sessionRef: row.sessionRef ?? null,
      taskId: row.taskId ?? null,
      status: row.status,
      error: row.error ?? null,
      inputText: row.inputText,
      injected: row.injected ?? null,
      attachments: row.attachments === undefined ? null : JSON.stringify(row.attachments),
      quote: row.quote === undefined ? null : JSON.stringify(row.quote),
      messageId: row.messageId ?? null,
      startedAt: row.startedAt,
      promptChars: row.promptChars ?? null,
      inboundMsgs: row.inboundMsgs ?? null,
    };

    const res = this.stmt(
      `INSERT INTO chat_turns(session_id, user_id, kind, origin, agent, model, session_ref, task_id, status, error,
        input_text, injected, attachments, quote, message_id, started_at, prompt_chars, inbound_msgs)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.sessionId,
      params.userId,
      params.kind,
      params.origin,
      params.agent,
      params.model,
      params.sessionRef,
      params.taskId,
      params.status,
      params.error,
      params.inputText,
      params.injected,
      params.attachments,
      params.quote,
      params.messageId,
      params.startedAt,
      params.promptChars,
      params.inboundMsgs,
    );
    return Number(res.lastInsertRowid);
  }

  /** 登记一条可被引用的消息（同一 turn 重复登记只算一次）。事务包一组，若 rows 超过 200 条则内部分批（防批量导入拖长事务）。 */
  upsertMessageRefs(rows: MessageRef[]): void {
    if (rows.length === 0) return;
    const st = this.stmt(
      `INSERT INTO chat_message_refs(message_id, direction, turn_id, user_id, body, quote, media, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, direction) DO UPDATE SET
         turn_id = COALESCE(excluded.turn_id, chat_message_refs.turn_id),
         user_id = COALESCE(excluded.user_id, chat_message_refs.user_id),
         body = COALESCE(excluded.body, chat_message_refs.body),
         quote = COALESCE(excluded.quote, chat_message_refs.quote),
         media = COALESCE(excluded.media, chat_message_refs.media),
         created_at = excluded.created_at`,
    );
    const BATCH_SIZE = 200;
    const batchCount = Math.ceil(rows.length / BATCH_SIZE);
    for (let b = 0; b < batchCount; b++) {
      const start = b * BATCH_SIZE;
      const batch = rows.slice(start, start + BATCH_SIZE);
      this.tx(() => {
        for (const r of batch)
          st.run(
            r.messageId,
            r.direction,
            r.turnId ?? null,
            r.userId ?? "",
            r.body ?? null,
            r.quote === undefined ? null : JSON.stringify(r.quote),
            r.media === undefined ? null : JSON.stringify(r.media),
            r.createdAt,
          );
      });
    }
  }

  /**
   * 按消息 ID 反查一条引用正文。
   *
   * 为什么先查 `chat_turns.message_id`：它是「整条消息」的权威记录（入站原文/出站正文），
   * 而 `chat_message_refs` 只是补充（附件占位、出站分片文字）。带 partial 片段时调用方拿到全文后自行切。
   * 同一 ID 可能有多行（重试重发），取最新一条。
   */
  findMessageById(messageId: string, userId?: string): MessageRef | undefined {
    const row = (
      userId
        ? this.stmt(
            `SELECT message_id, direction, turn_id, user_id, body, quote, media, created_at FROM chat_message_refs
             WHERE message_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1`,
          ).get(messageId, userId)
        : this.stmt(
            `SELECT message_id, direction, turn_id, user_id, body, quote, media, created_at FROM chat_message_refs
             WHERE message_id = ? ORDER BY created_at DESC LIMIT 1`,
          ).get(messageId)
    ) as
      | {
          message_id: string;
          direction: string;
          turn_id: number | null;
          user_id?: string | null;
          body?: string | null;
          quote?: string | null;
          media?: string | null;
          created_at: number;
        }
      | undefined;
    if (!row || (row.direction !== "in" && row.direction !== "out")) return undefined;
    const out: MessageRef = {
      messageId: row.message_id,
      direction: row.direction,
      turnId: row.turn_id === null ? null : Number(row.turn_id),
      createdAt: Number(row.created_at),
    };
    if (row.user_id) out.userId = row.user_id;
    if (row.body) out.body = row.body;
    if (row.quote) {
      try {
        out.quote = JSON.parse(row.quote);
      } catch {
        out.quote = row.quote;
      }
    }
    if (row.media) {
      try {
        out.media = JSON.parse(row.media);
      } catch {
        out.media = row.media;
      }
    }
    return out;
  }

  /** 判断某条消息引用是否已登记（用于调 inbound_msgs 时保持幂等）。 */
  hasMessageRef(messageId: string, direction: string, userId?: string): boolean {
    if (userId !== undefined) {
      return !!this.stmt(
        `SELECT 1 FROM chat_message_refs WHERE message_id = ? AND direction = ? AND user_id = ? LIMIT 1`,
      ).get(messageId, direction, userId);
    }
    return !!this.stmt(
      `SELECT 1 FROM chat_message_refs WHERE message_id = ? AND direction = ? LIMIT 1`,
    ).get(messageId, direction);
  }

  /** 回合进行中追加一条入站消息：同步递增 chat_turns.inbound_msgs（只增不重复）。 */
  bumpInboundMsgs(turnId: number, delta = 1): void {
    this.stmt(
      `UPDATE chat_turns SET inbound_msgs = COALESCE(inbound_msgs, 0) + ? WHERE id = ?`,
    ).run(delta, turnId);
  }

  /** 回合收尾：一次 UPDATE 补齐输出侧字段，避免「先写后跑」留下半行需要再扫表。 */
  /** 收尾时补一条可引用消息（出站正文/入站附件占位）：单独一句，不跟 INSERT 抢事务。 */
  addMessageRef(turnId: number | null, ref: Omit<MessageRef, "turnId">): void {
    this.upsertMessageRefs([{ ...ref, turnId }]);
  }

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
        // chat_message_refs.turn_id 是 ON DELETE SET NULL：引用索引保留，来源回合删掉后置空。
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
        // 引用行不随回合删除，只把 turn_id 置空。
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
