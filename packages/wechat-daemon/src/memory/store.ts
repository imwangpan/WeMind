/**
 * 记忆库存储层：每个微信账号一个 `<账号>/memory/memory.db`。
 *
 * 设计取舍见 docs/设计文档/记忆系统设计.md §3：SQLite 是唯一真相，`memory_versions`
 * 只追加；每次写操作同时更新当前状态、证据与 FTS 投影，整批操作在一个事务里提交。
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";

import { segmentText } from "../history/segment.js";
import {
  MEMORY_KINDS,
  MEMORY_ORIGINS,
  MEMORY_STATUSES,
  type EvidenceInput,
  type EvidenceRecord,
  type MemoryActor,
  type MemoryCreateInput,
  type MemoryJobRecord,
  type MemoryKind,
  type MemoryOpName,
  type MemoryOrigin,
  type MemoryRecord,
  type MemorySnapshot,
  type MemoryStatus,
  type MemoryUpdateInput,
  type MemoryVersionRecord,
} from "./types.js";

export const MEMORY_SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id            TEXT PRIMARY KEY,
  text          TEXT NOT NULL,
  kind          TEXT NOT NULL,
  scope         TEXT NOT NULL,
  status        TEXT NOT NULL,
  origin        TEXT NOT NULL,
  why           TEXT NOT NULL DEFAULT '',
  superseded_by TEXT,
  version       INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, status);
CREATE INDEX IF NOT EXISTS idx_memories_kind_status ON memories(kind, status);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at);

CREATE TABLE IF NOT EXISTS memory_evidence (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id   TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  session_id  TEXT,
  turn_id     INTEGER,
  quote       TEXT NOT NULL,
  source_at   INTEGER,
  verified    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_memory ON memory_evidence(memory_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_evidence_unique
  ON memory_evidence(memory_id, session_id, turn_id, quote);

CREATE TABLE IF NOT EXISTS memory_versions (
  memory_id   TEXT NOT NULL,
  version     INTEGER NOT NULL,
  op          TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT NOT NULL,
  actor       TEXT NOT NULL,
  job_id      TEXT,
  job_seq     INTEGER,
  reason      TEXT,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (memory_id, version)
);
CREATE INDEX IF NOT EXISTS idx_memory_versions_job ON memory_versions(job_id, job_seq);

CREATE TABLE IF NOT EXISTS memory_jobs (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  status      TEXT NOT NULL,
  started_at  INTEGER NOT NULL,
  finished_at INTEGER,
  turn_count  INTEGER NOT NULL DEFAULT 0,
  agent       TEXT,
  model       TEXT,
  counts_json TEXT,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_jobs_type_time ON memory_jobs(type, started_at);

CREATE TABLE IF NOT EXISTS memory_processed_turns (
  turn_id      INTEGER PRIMARY KEY,
  session_id   TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  job_id       TEXT,
  outcome      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_processed_job ON memory_processed_turns(job_id);
CREATE INDEX IF NOT EXISTS idx_memory_processed_session ON memory_processed_turns(session_id);

CREATE TABLE IF NOT EXISTS memory_usage (
  memory_id    TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
  search_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);

CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  memory_id UNINDEXED,
  text,
  why
);
`;

export type MemoryStoreOptions = {
  readOnly?: boolean;
  now?: () => number;
};

type Row = Record<string, unknown>;

function nowMs(store: MemoryStore): number {
  return store.now();
}

function newMemoryId(): string {
  return `m_${randomBytes(6).toString("hex")}`;
}

export function newJobId(type: string): string {
  return `job_${type}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function normalizeMemoryText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function parseSnapshot(json: string | null | undefined): MemorySnapshot | null {
  if (!json) return null;
  try {
    const v = JSON.parse(json) as MemorySnapshot;
    if (!v || typeof v !== "object" || typeof v.text !== "string") return null;
    return v;
  } catch {
    return null;
  }
}

function recordFromRow(row: Row, evidence: EvidenceRecord[]): MemoryRecord {
  return {
    id: String(row.id),
    text: String(row.text),
    kind: String(row.kind) as MemoryKind,
    scope: String(row.scope),
    status: String(row.status) as MemoryStatus,
    origin: String(row.origin) as MemoryOrigin,
    why: String(row.why),
    ...(row.superseded_by == null ? {} : { superseded_by: String(row.superseded_by) }),
    version: Number(row.version),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
    evidence,
  };
}

function snapshotOf(rec: MemoryRecord): MemorySnapshot {
  return {
    text: rec.text,
    kind: rec.kind,
    scope: rec.scope,
    status: rec.status,
    origin: rec.origin,
    why: rec.why,
    superseded_by: rec.superseded_by ?? null,
    evidence: rec.evidence.map((e) => ({
      session_id: e.session_id ?? null,
      turn_id: e.turn_id ?? null,
      quote: e.quote,
      source_at: e.source_at ?? null,
      verified: e.verified ? 1 : 0,
    })),
  };
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(",");
}

export class MemoryStore {
  readonly path: string;
  readonly readOnly: boolean;
  private readonly db: DatabaseSync;
  private readonly nowFn: () => number;
  private txDepth = 0;
  private closed = false;

  constructor(dbPath: string, opts: MemoryStoreOptions = {}) {
    this.path = dbPath;
    this.readOnly = opts.readOnly === true;
    this.nowFn = opts.now ?? Date.now;
    if (this.readOnly) {
      if (!fs.existsSync(dbPath)) throw new Error(`记忆库不存在：${dbPath}`);
      this.db = new DatabaseSync(dbPath, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec("PRAGMA query_only = ON");
      return;
    }
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  now(): number {
    return this.nowFn();
  }

  private migrate(): void {
    // 先检查版本再跑 DDL：比当前程序新的库不能被旧程序先改表结构。
    const hasMeta = this.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_meta'",
    );
    const cur = hasMeta ? this.getMeta("schema_version") : undefined;
    if (cur && Number(cur) > MEMORY_SCHEMA_VERSION)
      throw new Error(
        `记忆库版本 ${cur} 比当前程序支持的 ${MEMORY_SCHEMA_VERSION} 新，请升级 WeMind 后再打开。`,
      );
    this.db.exec(SCHEMA);
    // 兼容早期开发版建出的库：memories.why 是后加列。
    try {
      const cols = this.db.prepare("PRAGMA table_info(memories)").all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === "why")) {
        this.db.exec("ALTER TABLE memories ADD COLUMN why TEXT NOT NULL DEFAULT ''");
      }
    } catch {
      /* ignore */
    }
    if (!cur) this.setMetaRaw("schema_version", String(MEMORY_SCHEMA_VERSION));
    else if (Number(cur) < MEMORY_SCHEMA_VERSION)
      this.setMetaRaw("schema_version", String(MEMORY_SCHEMA_VERSION));
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error("记忆库以只读方式打开，不能写入。");
  }

  query<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  /** 事务边界：嵌套调用复用外层事务；任何异常整体回滚。 */
  transaction<T>(fn: () => T): T {
    this.assertWritable();
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      this.txDepth += 1;
      try {
        const out = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        return out;
      } catch (e) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          /* 保留原始异常 */
        }
        throw e;
      } finally {
        this.txDepth -= 1;
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* 保留原始异常 */
      }
      throw e;
    } finally {
      this.txDepth = 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      /* 关闭失败不影响退出 */
    }
  }

  // ---- 元数据 -------------------------------------------------------------

  getMeta(key: string): string | undefined {
    const row = this.get<{ value: string }>("SELECT value FROM memory_meta WHERE key = ?", key);
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.assertWritable();
    this.setMetaRaw(key, value);
  }

  private setMetaRaw(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO memory_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.assertWritable();
    this.db.prepare("DELETE FROM memory_meta WHERE key = ?").run(key);
  }

  // ---- 读取 ---------------------------------------------------------------

  getEvidence(memoryId: string): EvidenceRecord[] {
    const rows = this.query<Row>(
      "SELECT * FROM memory_evidence WHERE memory_id = ? ORDER BY id ASC",
      memoryId,
    );
    return rows.map((r) => ({
      id: Number(r.id),
      session_id: r.session_id == null ? null : String(r.session_id),
      turn_id: r.turn_id == null ? null : Number(r.turn_id),
      quote: String(r.quote),
      source_at: r.source_at == null ? null : Number(r.source_at),
      verified: Number(r.verified ?? 0),
      created_at: r.created_at == null ? undefined : Number(r.created_at),
    }));
  }

  getMemory(id: string): MemoryRecord | undefined {
    const row = this.get<Row>("SELECT * FROM memories WHERE id = ?", id);
    if (!row) return undefined;
    return recordFromRow(row, this.getEvidence(id));
  }

  requireMemory(id: string): MemoryRecord {
    const rec = this.getMemory(id);
    if (!rec) throw new Error(`记忆不存在：${id}`);
    return rec;
  }

  listMemories(
    opts: {
      scope?: string | string[];
      status?: string | string[];
      kind?: string | string[];
      limit?: number;
      order?: "updated" | "created" | "scope";
    } = {},
  ): MemoryRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    const addIn = (col: string, val: string | string[] | undefined): void => {
      if (val === undefined) return;
      const list = Array.isArray(val) ? val : [val];
      if (!list.length) {
        // 显式空数组表示“匹配不了任何项”，不能当成未传过滤条件。
        where.push("1 = 0");
        return;
      }
      where.push(`${col} IN (${placeholders(list.length)})`);
      params.push(...list);
    };
    addIn("scope", opts.scope);
    addIn("status", opts.status);
    addIn("kind", opts.kind);
    const order =
      opts.order === "created"
        ? "created_at DESC, id ASC"
        : opts.order === "scope"
          ? "scope ASC, kind ASC, updated_at DESC, id ASC"
          : "updated_at DESC, id ASC";
    const limit = opts.limit && opts.limit > 0 ? ` LIMIT ${Math.floor(opts.limit)}` : "";
    const rows = this.query<Row>(
      `SELECT * FROM memories ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order}${limit}`,
      ...params,
    );
    return rows.map((r) => recordFromRow(r, this.getEvidence(String(r.id))));
  }

  countMemories(): {
    total: number;
    byStatus: Record<string, number>;
    byKind: Record<string, number>;
    byScope: Record<string, number>;
  } {
    const byStatus: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    const byScope: Record<string, number> = {};
    for (const r of this.query<{ status: string; n: number }>(
      "SELECT status, COUNT(*) AS n FROM memories GROUP BY status",
    ))
      byStatus[r.status] = Number(r.n);
    for (const r of this.query<{ kind: string; n: number }>(
      "SELECT kind, COUNT(*) AS n FROM memories GROUP BY kind",
    ))
      byKind[r.kind] = Number(r.n);
    for (const r of this.query<{ scope: string; n: number }>(
      "SELECT scope, COUNT(*) AS n FROM memories GROUP BY scope ORDER BY scope",
    ))
      byScope[r.scope] = Number(r.n);
    const total = Number(
      (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM memories")?.n ?? 0) as number,
    );
    return { total, byStatus, byKind, byScope };
  }

  findDuplicate(scope: string, text: string, excludeId?: string): MemoryRecord | undefined {
    const target = normalizeMemoryText(text);
    const rows = this.query<Row>(
      `SELECT * FROM memories WHERE scope = ? AND status IN ('active','candidate') ${excludeId ? "AND id <> ?" : ""} ORDER BY updated_at DESC`,
      ...(excludeId ? [scope, excludeId] : [scope]),
    );
    for (const row of rows) {
      if (normalizeMemoryText(String(row.text)) === target)
        return recordFromRow(row, this.getEvidence(String(row.id)));
    }
    return undefined;
  }

  // ---- 版本 ---------------------------------------------------------------

  getVersions(memoryId: string): MemoryVersionRecord[] {
    return this.query<MemoryVersionRecord>(
      "SELECT * FROM memory_versions WHERE memory_id = ? ORDER BY version ASC",
      memoryId,
    ).map((v) => ({
      ...v,
      version: Number(v.version),
      created_at: Number(v.created_at),
      job_seq: v.job_seq == null ? null : Number(v.job_seq),
    }));
  }

  getVersion(memoryId: string, version: number): MemoryVersionRecord | undefined {
    const row = this.get<MemoryVersionRecord>(
      "SELECT * FROM memory_versions WHERE memory_id = ? AND version = ?",
      memoryId,
      version,
    );
    return row
      ? { ...row, version: Number(row.version), created_at: Number(row.created_at) }
      : undefined;
  }

  jobVersions(jobId: string): MemoryVersionRecord[] {
    return this.query<MemoryVersionRecord>(
      "SELECT * FROM memory_versions WHERE job_id = ? ORDER BY CASE WHEN job_seq IS NULL THEN 1 ELSE 0 END, job_seq ASC, created_at ASC, version ASC",
      jobId,
    ).map((v) => ({
      ...v,
      version: Number(v.version),
      created_at: Number(v.created_at),
      job_seq: v.job_seq == null ? null : Number(v.job_seq),
    }));
  }

  // ---- 写入 ---------------------------------------------------------------

  private normalizeEvidence(
    list: EvidenceInput[],
  ): Array<Required<Pick<EvidenceInput, "quote">> & EvidenceInput> {
    const seen = new Set<string>();
    const out: Array<EvidenceInput & { quote: string }> = [];
    for (const e of list) {
      const quote = String(e.quote ?? "").trim();
      if (!quote) continue;
      const key = `${e.session_id ?? ""}|${e.turn_id ?? ""}|${quote}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...e, quote });
    }
    return out as Array<EvidenceInput & { quote: string }>;
  }

  private insertEvidence(memoryId: string, list: EvidenceInput[], createdAt: number): void {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO memory_evidence(memory_id, session_id, turn_id, quote, source_at, verified, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of this.normalizeEvidence(list)) {
      stmt.run(
        memoryId,
        e.session_id ?? null,
        e.turn_id ?? null,
        e.quote,
        e.source_at ?? null,
        e.verified ? 1 : 0,
        createdAt,
      );
    }
  }

  private syncFts(rec: MemoryRecord): void {
    this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ?").run(rec.id);
    this.db
      .prepare("INSERT INTO memory_fts(memory_id, text, why) VALUES(?, ?, ?)")
      .run(rec.id, segmentText(rec.text), segmentText(rec.why));
  }

  private insertVersion(
    memoryId: string,
    version: number,
    op: MemoryOpName,
    before: MemoryRecord | null,
    after: MemoryRecord,
    meta: MemoryActor,
    createdAt: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO memory_versions(memory_id, version, op, before_json, after_json, actor, job_id, job_seq, reason, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        memoryId,
        version,
        op,
        before ? JSON.stringify(snapshotOf(before)) : null,
        JSON.stringify(snapshotOf(after)),
        meta.actor,
        meta.jobId ?? null,
        meta.jobSeq ?? null,
        meta.reason ?? null,
        createdAt,
      );
  }

  /** 创建记忆；同作用域规范化文本完全相同则返回已有项（duplicate=true），不追加版本。 */
  createMemory(
    input: MemoryCreateInput,
    meta: MemoryActor,
  ): { record: MemoryRecord; duplicate: boolean } {
    this.assertWritable();
    return this.transaction(() => {
      const dup = this.findDuplicate(input.scope, input.text);
      if (dup) return { record: dup, duplicate: true };
      const now = nowMs(this);
      const id = newMemoryId();
      this.db
        .prepare(
          `INSERT INTO memories(id, text, kind, scope, status, origin, why, superseded_by, version, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          input.text.trim(),
          input.kind,
          input.scope,
          input.status,
          input.origin,
          input.why,
          input.superseded_by ?? null,
          now,
          now,
        );
      this.insertEvidence(id, input.evidence, now);
      const rec = this.requireMemory(id);
      this.insertVersion(id, 1, "create", null, rec, meta, now);
      this.syncFts(rec);
      return { record: rec, duplicate: false };
    });
  }

  private applyUpdate(
    existing: MemoryRecord,
    patch: MemoryUpdateInput,
    op: MemoryOpName,
    meta: MemoryActor,
  ): MemoryRecord {
    const now = nowMs(this);
    const nextText = patch.text !== undefined ? patch.text.trim() : existing.text;
    const nextKind = patch.kind ?? existing.kind;
    const nextScope = patch.scope ?? existing.scope;
    const nextStatus = patch.status ?? existing.status;
    const nextOrigin = patch.origin ?? existing.origin;
    const nextWhy = patch.why ?? existing.why;
    const nextSup =
      patch.superseded_by !== undefined ? patch.superseded_by : (existing.superseded_by ?? null);
    const nextVersion = existing.version + 1;
    this.db
      .prepare(
        `UPDATE memories SET text = ?, kind = ?, scope = ?, status = ?, origin = ?, why = ?, superseded_by = ?, version = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        nextText,
        nextKind,
        nextScope,
        nextStatus,
        nextOrigin,
        nextWhy,
        nextSup,
        nextVersion,
        now,
        existing.id,
      );
    if (patch.evidence !== undefined) {
      this.db.prepare("DELETE FROM memory_evidence WHERE memory_id = ?").run(existing.id);
      this.insertEvidence(existing.id, patch.evidence, now);
    }
    const rec = this.requireMemory(existing.id);
    this.insertVersion(existing.id, nextVersion, op, existing, rec, meta, now);
    this.syncFts(rec);
    return rec;
  }

  updateMemory(id: string, patch: MemoryUpdateInput, meta: MemoryActor): MemoryRecord {
    this.assertWritable();
    return this.transaction(() => {
      const existing = this.requireMemory(id);
      if (patch.scope !== undefined || patch.text !== undefined) {
        const nextScope = patch.scope ?? existing.scope;
        const nextText = patch.text ?? existing.text;
        const dup = this.findDuplicate(nextScope, nextText, id);
        if (dup) throw new Error(`同作用域已有相同记忆：${dup.id}`);
      }
      return this.applyUpdate(existing, patch, "update", meta);
    });
  }

  archiveMemory(id: string, meta: MemoryActor, op: "archive" | "forget" = "archive"): MemoryRecord {
    this.assertWritable();
    return this.transaction(() => {
      const existing = this.requireMemory(id);
      if (existing.status === "archived") return existing;
      return this.applyUpdate(existing, { status: "archived" }, op, meta);
    });
  }

  promoteMemory(id: string, meta: MemoryActor): MemoryRecord {
    this.assertWritable();
    return this.transaction(() => {
      const existing = this.requireMemory(id);
      if (existing.status === "archived") throw new Error(`不能提升已归档的记忆：${id}`);
      if (existing.status === "active") return existing;
      return this.applyUpdate(existing, { status: "active" }, "promote", meta);
    });
  }

  /** 用新内容替代旧记忆：在同一事务中创建/更新新项并把旧项标 superseded。 */
  supersedeMemory(
    oldId: string,
    input: MemoryCreateInput,
    meta: MemoryActor,
  ): { record: MemoryRecord; replaced: MemoryRecord } {
    this.assertWritable();
    return this.transaction(() => {
      const old = this.requireMemory(oldId);
      if (old.status === "archived") throw new Error(`不能替代已归档的记忆：${oldId}`);
      const created = this.createMemory(input, meta);
      if (created.duplicate && created.record.id === oldId) {
        // 同作用域同文本：不能把旧项标成被自己替代；直接按新输入更新旧项。
        const updated = this.applyUpdate(
          this.requireMemory(oldId),
          {
            text: input.text,
            kind: input.kind,
            scope: input.scope,
            status: input.status,
            origin: input.origin,
            why: input.why,
            evidence: input.evidence,
          },
          "update",
          meta,
        );
        return { record: updated, replaced: updated };
      }
      const replaced = this.applyUpdate(
        this.requireMemory(oldId),
        { status: "superseded", superseded_by: created.record.id },
        "supersede",
        { ...meta, jobSeq: (meta.jobSeq ?? 0) + 1 },
      );
      return { record: created.record, replaced };
    });
  }

  /** 把一条记忆标记为被另一条已存在记忆替代。 */
  markSuperseded(oldId: string, byId: string, meta: MemoryActor): MemoryRecord {
    this.assertWritable();
    return this.transaction(() => {
      const old = this.requireMemory(oldId);
      const by = this.requireMemory(byId);
      if (old.scope !== by.scope) throw new Error("替代记忆必须与被替代记忆同作用域。");
      if (old.id === by.id) throw new Error("不能替代自己。");
      return this.applyUpdate(
        old,
        { status: "superseded", superseded_by: by.id },
        "supersede",
        meta,
      );
    });
  }

  /** 回滚单条到某版本：读取该版本 after_json，作为新版本追加（不删后续版本）。 */
  rollbackMemory(id: string, toVersion: number, actor: string, reason?: string): MemoryRecord {
    this.assertWritable();
    return this.transaction(() => {
      const current = this.requireMemory(id);
      const target = this.getVersion(id, toVersion);
      if (!target) throw new Error(`记忆 ${id} 没有版本 ${toVersion}`);
      const snap = parseSnapshot(target.after_json);
      if (!snap) throw new Error(`记忆 ${id} 的版本 ${toVersion} 快照损坏`);
      const now = nowMs(this);
      const nextVersion = current.version + 1;
      this.restoreSnapshot(current, snap, nextVersion, now);
      const rec = this.requireMemory(id);
      this.insertVersion(
        id,
        nextVersion,
        "rollback",
        current,
        rec,
        { actor, reason: reason ?? `rollback to v${toVersion}` },
        now,
      );
      this.syncFts(rec);
      return rec;
    });
  }

  private restoreSnapshot(
    current: MemoryRecord,
    snap: MemorySnapshot,
    version: number,
    now: number,
  ): void {
    const dup = this.findDuplicate(snap.scope, snap.text, current.id);
    if (dup) throw new Error(`回滚目标作用域已有相同记忆：${dup.id}`);
    this.db
      .prepare(
        `UPDATE memories SET text = ?, kind = ?, scope = ?, status = ?, origin = ?, why = ?, superseded_by = ?, version = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        snap.text,
        snap.kind,
        snap.scope,
        snap.status,
        snap.origin,
        snap.why,
        snap.superseded_by ?? null,
        version,
        now,
        current.id,
      );
    this.db.prepare("DELETE FROM memory_evidence WHERE memory_id = ?").run(current.id);
    this.insertEvidence(current.id, snap.evidence ?? [], now);
  }

  /** 按 job_id 整批回滚：恢复每个记忆在该任务前的第一份快照；新建项归档。 */
  rollbackJob(
    jobId: string,
    actor: string,
    opts: { dryRun?: boolean } = {},
  ): { changes: Array<{ memoryId: string; action: "restore" | "archive" }>; dryRun: boolean } {
    this.assertWritable();
    return this.transaction(() => {
      const job = this.getJob(jobId);
      if (!job) throw new Error(`任务不存在：${jobId}`);
      if (job.status === "running") throw new Error(`任务 ${jobId} 仍在运行，不能回滚。`);
      if (job.status === "rolled_back") throw new Error(`任务 ${jobId} 已回滚过，不能重复回滚。`);
      const versions = this.jobVersions(jobId);
      const first = new Map<string, MemoryVersionRecord>();
      for (const v of versions) if (!first.has(v.memory_id)) first.set(v.memory_id, v);
      const plan: Array<{
        memoryId: string;
        action: "restore" | "archive";
        before: MemorySnapshot | null;
      }> = [];
      for (const [memoryId, v] of first) {
        const before = parseSnapshot(v.before_json ?? null);
        plan.push({ memoryId, action: before ? "restore" : "archive", before });
      }
      if (opts.dryRun) {
        return {
          dryRun: true,
          changes: plan.map((p) => ({ memoryId: p.memoryId, action: p.action })),
        };
      }
      const now = nowMs(this);
      for (const p of plan) {
        const current = this.getMemory(p.memoryId);
        if (!current) continue; // 已被物理清除
        const nextVersion = current.version + 1;
        if (p.action === "restore" && p.before) {
          this.restoreSnapshot(current, p.before, nextVersion, now);
        } else {
          this.db
            .prepare(
              "UPDATE memories SET status = 'archived', version = ?, updated_at = ? WHERE id = ?",
            )
            .run(nextVersion, now, p.memoryId);
        }
        const after = this.requireMemory(p.memoryId);
        this.insertVersion(
          p.memoryId,
          nextVersion,
          "rollback",
          current,
          after,
          { actor, reason: `rollback job ${jobId}` },
          now,
        );
        this.syncFts(after);
      }
      this.db
        .prepare("UPDATE memory_jobs SET status = 'rolled_back', finished_at = ? WHERE id = ?")
        .run(now, jobId);
      return {
        dryRun: false,
        changes: plan.map((p) => ({ memoryId: p.memoryId, action: p.action })),
      };
    });
  }

  /** 清理超过保留期的 archived 记忆（且不被其它记忆的 superseded_by 引用）。 */
  pruneArchived(olderThanMs: number): number {
    this.assertWritable();
    const cutoff = this.now() - olderThanMs;
    const rows = this.query<{ id: string }>(
      `SELECT id FROM memories
       WHERE status = 'archived' AND updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.superseded_by = memories.id)
       ORDER BY updated_at ASC`,
      cutoff,
    );
    let removed = 0;
    for (const r of rows) {
      if (this.purgeMemory(r.id)) removed += 1;
    }
    return removed;
  }

  /** 物理清除：仅 CLI 显式 --yes 调用；不可回滚。 */
  purgeMemory(id: string): boolean {
    this.assertWritable();
    return this.transaction(() => {
      const exists = this.get<{ id: string }>("SELECT id FROM memories WHERE id = ?", id);
      if (!exists) return false;
      this.db.prepare("UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?").run(id);
      this.db.prepare("DELETE FROM memory_fts WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memory_versions WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memory_usage WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memory_evidence WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      return true;
    });
  }

  rebuildFts(): number {
    this.assertWritable();
    return this.transaction(() => {
      this.db.exec("DELETE FROM memory_fts");
      const rows = this.listMemories();
      for (const r of rows) this.syncFts(r);
      return rows.length;
    });
  }

  // ---- 使用统计 -----------------------------------------------------------

  recordUsage(ids: string[], at: number = nowMs(this)): void {
    if (this.readOnly || ids.length === 0) return;
    try {
      const stmt = this.db.prepare(
        `INSERT INTO memory_usage(memory_id, search_count, last_used_at) VALUES(?, 1, ?)
         ON CONFLICT(memory_id) DO UPDATE SET search_count = search_count + 1, last_used_at = excluded.last_used_at`,
      );
      this.transaction(() => {
        for (const id of ids) stmt.run(id, at);
      });
    } catch {
      /* 使用统计失败不影响检索 */
    }
  }

  // ---- 任务与台账 ---------------------------------------------------------

  createJob(
    input: Omit<MemoryJobRecord, "turn_count" | "finished_at"> & {
      finished_at?: number | null;
      turn_count?: number;
    },
  ): void {
    this.assertWritable();
    this.db
      .prepare(
        `INSERT INTO memory_jobs(id, type, status, started_at, finished_at, turn_count, agent, model, counts_json, error)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.type,
        input.status,
        input.started_at,
        input.finished_at ?? null,
        input.turn_count ?? 0,
        input.agent ?? null,
        input.model ?? null,
        input.counts_json ?? null,
        input.error ?? null,
      );
  }

  updateJob(id: string, patch: Partial<Omit<MemoryJobRecord, "id" | "type" | "started_at">>): void {
    this.assertWritable();
    const fields: string[] = [];
    const params: SQLInputValue[] = [];
    const add = (col: string, val: unknown): void => {
      if (val === undefined) return;
      fields.push(`${col} = ?`);
      params.push(val as SQLInputValue);
    };
    add("status", patch.status);
    add("finished_at", patch.finished_at);
    if (patch.turn_count !== undefined) add("turn_count", patch.turn_count);
    add("agent", patch.agent);
    add("model", patch.model);
    add("counts_json", patch.counts_json);
    add("error", patch.error);
    if (!fields.length) return;
    this.db.prepare(`UPDATE memory_jobs SET ${fields.join(", ")} WHERE id = ?`).run(...params, id);
  }

  getJob(id: string): MemoryJobRecord | undefined {
    const row = this.get<MemoryJobRecord>("SELECT * FROM memory_jobs WHERE id = ?", id);
    if (!row) return undefined;
    return {
      ...row,
      turn_count: Number(row.turn_count),
      started_at: Number(row.started_at),
      finished_at: row.finished_at == null ? null : Number(row.finished_at),
    };
  }

  listJobs(limit = 10, type?: "daily" | "weekly"): MemoryJobRecord[] {
    const rows = type
      ? this.query<MemoryJobRecord>(
          "SELECT * FROM memory_jobs WHERE type = ? ORDER BY started_at DESC LIMIT ?",
          type,
          limit,
        )
      : this.query<MemoryJobRecord>(
          "SELECT * FROM memory_jobs ORDER BY started_at DESC LIMIT ?",
          limit,
        );
    return rows.map((r) => ({
      ...r,
      turn_count: Number(r.turn_count),
      started_at: Number(r.started_at),
      finished_at: r.finished_at == null ? null : Number(r.finished_at),
    }));
  }

  processedTurnIds(): Set<number> {
    const rows = this.query<{ turn_id: number }>("SELECT turn_id FROM memory_processed_turns");
    return new Set(rows.map((r) => Number(r.turn_id)));
  }

  processedCount(): number {
    return Number(
      (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_processed_turns")?.n ??
        0) as number,
    );
  }

  markProcessed(
    turns: Array<{ turn_id: number; session_id: string }>,
    jobId: string,
    outcome: "done" | "skipped",
    at: number = nowMs(this),
  ): void {
    this.assertWritable();
    const stmt = this.db.prepare(
      `INSERT INTO memory_processed_turns(turn_id, session_id, processed_at, job_id, outcome)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(turn_id) DO UPDATE SET session_id = excluded.session_id, processed_at = excluded.processed_at, job_id = excluded.job_id, outcome = excluded.outcome`,
    );
    for (const t of turns) stmt.run(t.turn_id, t.session_id, at, jobId, outcome);
  }

  /** 只清理聊天库里已经不存在的 turn_id 台账，不按时间删。 */
  pruneProcessedTurns(existingTurnIds: Set<number>): number {
    this.assertWritable();
    return this.transaction(() => {
      const rows = this.query<{ turn_id: number }>("SELECT turn_id FROM memory_processed_turns");
      const del = this.db.prepare("DELETE FROM memory_processed_turns WHERE turn_id = ?");
      let n = 0;
      for (const r of rows) {
        if (!existingTurnIds.has(Number(r.turn_id))) {
          del.run(Number(r.turn_id));
          n += 1;
        }
      }
      return n;
    });
  }

  // ---- 任务锁 -------------------------------------------------------------

  acquireLock(owner: string, now: number = nowMs(this), staleMs = 2 * 60 * 60 * 1000): boolean {
    this.assertWritable();
    return this.transaction(() => {
      const raw = this.getMeta("job_lock");
      if (raw) {
        try {
          const lock = JSON.parse(raw) as {
            owner?: string;
            pid?: number;
            started_at?: number;
            heartbeat_at?: number;
          };
          const at = Number(lock.heartbeat_at ?? lock.started_at ?? 0);
          if (at > 0) {
            const age = now - at;
            // 正常前进且未过期：锁仍在使用。时钟回拨超过 5 分钟视为陈旧，避免锁到未来。
            if (age >= 0 && age < staleMs) return false;
            if (age < 0 && -age <= 5 * 60 * 1000) return false;
          }
        } catch {
          /* 坏锁视为陈旧 */
        }
      }
      this.setMetaRaw(
        "job_lock",
        JSON.stringify({ owner, pid: process.pid, started_at: now, heartbeat_at: now }),
      );
      return true;
    });
  }

  /** 任务运行期间定期续锁，避免长时间任务被误判为陈旧锁。 */
  refreshLock(owner: string, now: number = nowMs(this)): void {
    if (this.readOnly) return;
    try {
      this.transaction(() => {
        const raw = this.getMeta("job_lock");
        if (!raw) return;
        const lock = JSON.parse(raw) as { owner?: string; started_at?: number };
        if (lock.owner !== owner) return;
        this.setMetaRaw(
          "job_lock",
          JSON.stringify({
            owner,
            pid: process.pid,
            started_at: lock.started_at ?? now,
            heartbeat_at: now,
          }),
        );
      });
    } catch {
      /* 续锁失败不打断任务；下次失败锁过期后可恢复 */
    }
  }

  releaseLock(owner: string): void {
    if (this.readOnly) return;
    try {
      const raw = this.getMeta("job_lock");
      if (!raw) return;
      const lock = JSON.parse(raw) as { owner?: string };
      if (lock.owner === owner) this.deleteMeta("job_lock");
    } catch {
      /* ignore */
    }
  }
}

export function memoryDbPath(accountDirPath: string): string {
  return path.join(accountDirPath, "memory", "memory.db");
}

export function memoryExportDir(accountDirPath: string): string {
  return path.join(accountDirPath, "memory", "export");
}

export function memoryTmpDir(accountDirPath: string, jobId: string): string {
  return path.join(accountDirPath, "memory", "tmp", jobId);
}

export function assertValidKind(v: unknown): v is MemoryKind {
  return typeof v === "string" && (MEMORY_KINDS as readonly string[]).includes(v);
}

export function assertValidStatus(v: unknown): v is MemoryStatus {
  return typeof v === "string" && (MEMORY_STATUSES as readonly string[]).includes(v);
}

export function assertValidOrigin(v: unknown): v is MemoryOrigin {
  return typeof v === "string" && (MEMORY_ORIGINS as readonly string[]).includes(v);
}
