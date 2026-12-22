/**
 * 记忆服务：CLI、控制 MCP、微信/Agent 共用同一套校验、事务、版本与导出行为。
 * 存储层只认账号目录，所有路径从这里派生；不接收跨账号路径。
 */

import fs from "node:fs";
import nodePath from "node:path";
import { readWechatSettings, type MemorySettings } from "../agents/config/wechat-settings.js";
import { getSessionCwd } from "../agents/config/session-cwd.js";
import { getTurn, openHistoryForRead } from "../history/query.js";
import { resolveScope, normalizeScope } from "./scope.js";
import { searchMemories, type MemorySearchResult } from "./search.js";
import {
  MemoryStore,
  memoryDbPath,
  memoryExportDir,
  MEMORY_SCHEMA_VERSION,
  assertValidKind,
  assertValidOrigin,
} from "./store.js";
import { writeMemoryExport, renderMemoryExport, type MemoryExportFormat } from "./export.js";
import {
  MEMORY_STATUSES,
  type EvidenceInput,
  type MemoryKind,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryVersionRecord,
  type MemoryJobRecord,
} from "./types.js";

export type MemoryStatusReport = {
  account: string;
  dbPath: string;
  exists: boolean;
  schemaVersion?: number;
  counts: {
    total: number;
    byStatus: Record<string, number>;
    byKind: Record<string, number>;
    byScope: Record<string, number>;
  };
  processedTurns: number;
  pendingTurns?: number;
  lastJobs: MemoryJobRecord[];
  settings: MemorySettings;
  nextDaily?: string;
  nextWeekly?: string;
};

export type SaveMemoryInput = {
  text: string;
  kind: string;
  scope?: string;
  cwd?: string;
  why: string;
  quote: string;
  confirmed?: boolean;
  replaces?: string;
  sessionId?: string;
  turnId?: number;
  origin?: string;
  actor?: string;
};

export type SaveMemoryResult = {
  record: MemoryRecord;
  duplicate: boolean;
  replaced?: MemoryRecord;
  similar: Array<Pick<MemoryRecord, "id" | "text" | "kind" | "scope" | "status">>;
};

function normQuote(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** 用 turn_id 从聊天库只读补全证据的会话/时间，并校验 quote 是否在回合原文中。 */
function deriveSaveEvidence(
  accountDir: string,
  turnId: number,
  quote: string,
  now: number,
): EvidenceInput {
  const history = openHistoryForRead(accountDir);
  if (!history) return { turn_id: turnId, quote, source_at: now, verified: 0 };
  try {
    const turn = getTurn(history, turnId, { maxEvents: 2000 });
    if (!turn) return { turn_id: turnId, quote, source_at: now, verified: 0 };
    const q = normQuote(quote);
    const inInput = normQuote(turn.inputText).includes(q);
    const inSent = normQuote(turn.sentText ?? "").includes(q);
    const inEvents = turn.events.some((e) =>
      normQuote(`${e.text ?? ""} ${e.detail ?? ""}`).includes(q),
    );
    return {
      session_id: turn.sessionId,
      turn_id: turn.id,
      quote,
      source_at: turn.startedAt || now,
      // 直存不整条拒绝，quote 命中原文才记 verified=1。
      verified: inInput || inSent || inEvents ? 1 : 0,
    };
  } catch {
    return { turn_id: turnId, quote, source_at: now, verified: 0 };
  } finally {
    try {
      history.close();
    } catch {
      /* ignore */
    }
  }
}

function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 只读统计待处理回合；聊天库不存在时返回 undefined，不创建任何库。 */
function countPendingTurnsForStatus(accountDir: string, store: MemoryStore): number | undefined {
  const history = openHistoryForRead(accountDir);
  if (!history) return undefined;
  try {
    const processed = store.processedTurnIds();
    const rows = history.query<{ id: number }>(
      "SELECT id FROM chat_turns WHERE ended_at IS NOT NULL",
    );
    let n = 0;
    for (const r of rows) if (!processed.has(Number(r.id))) n += 1;
    return n;
  } catch {
    return undefined;
  } finally {
    try {
      history.close();
    } catch {
      /* ignore */
    }
  }
}

/** 计算下一个本机时间点（每日/每周），仅用于状态展示。 */
export function nextRunAt(now: number, time: string, weekday?: number): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m) return undefined;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  const d = new Date(now);
  d.setSeconds(0, 0);
  d.setHours(hour, minute, 0, 0);
  if (weekday !== undefined) {
    const diff = (weekday - d.getDay() + 7) % 7;
    if (diff === 0 && d.getTime() <= now) d.setDate(d.getDate() + 7);
    else d.setDate(d.getDate() + diff);
  } else if (d.getTime() <= now) {
    d.setDate(d.getDate() + 1);
  }
  return d.toISOString();
}

export function effectiveProjectScope(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    return resolveScope("project", cwd);
  } catch {
    return undefined;
  }
}

export class MemoryService {
  readonly accountDir: string;
  readonly accountKey: string;
  private readonly nowFn: () => number;
  private storeCache?: MemoryStore;
  private storeReadOnly?: boolean;

  constructor(accountDir: string, accountKey?: string, now: () => number = Date.now) {
    this.accountDir = accountDir;
    this.accountKey = accountKey ?? accountDir;
    this.nowFn = now;
  }

  get dbPath(): string {
    return memoryDbPath(this.accountDir);
  }

  get exportDir(): string {
    return memoryExportDir(this.accountDir);
  }

  settings(): MemorySettings {
    return readWechatSettings(this.accountDir).settings.memory;
  }

  private store(opts: { readOnly?: boolean } = {}): MemoryStore | undefined {
    if (opts.readOnly) {
      if (this.storeCache && this.storeReadOnly === true) return this.storeCache;
      if (!this.exists()) return undefined;
      this.close();
      const s = new MemoryStore(this.dbPath, { readOnly: true, now: this.nowFn });
      this.storeCache = s;
      this.storeReadOnly = true;
      return s;
    }
    if (this.storeCache && this.storeReadOnly === false) return this.storeCache;
    this.close();
    const s = new MemoryStore(this.dbPath, { now: this.nowFn });
    this.storeCache = s;
    this.storeReadOnly = false;
    return s;
  }

  /** 需要写权限时打开已有库；不存在返回 undefined（读操作不建空库）。 */
  openExisting(write = false): MemoryStore | undefined {
    if (!this.exists()) return undefined;
    return this.store({ readOnly: !write });
  }

  /** 写操作专用：库不存在就创建（首次保存记忆）。 */
  openWritable(): MemoryStore {
    return this.store({ readOnly: false })!;
  }

  exists(): boolean {
    try {
      return fs.existsSync(this.dbPath);
    } catch {
      return false;
    }
  }

  close(): void {
    try {
      this.storeCache?.close();
    } catch {
      /* ignore */
    }
    this.storeCache = undefined;
    this.storeReadOnly = undefined;
  }

  search(opts: {
    query?: string;
    scope?: string;
    cwd?: string;
    kind?: string | string[];
    status?: string | string[];
    limit?: number;
  }): MemorySearchResult {
    const s = this.openExisting(this.settings().enabled);
    if (!s) {
      return {
        items: [],
        query: opts.query ?? "",
        scope: opts.scope ?? "auto",
        mode: "none",
        note: "还没有记忆；先用 memory_save 保存，或等待每日整理生成。",
      };
    }
    return searchMemories(s, { ...opts, now: this.nowFn() });
  }

  list(opts: {
    scope?: string;
    cwd?: string;
    kind?: string | string[];
    status?: string | string[];
    limit?: number;
    order?: "updated" | "created";
  }): MemoryRecord[] {
    const s = this.openExisting(false);
    if (!s) return [];
    const status = opts.status
      ? (Array.isArray(opts.status) ? opts.status : opts.status.split(","))
          .map((x) => x.trim())
          .filter(Boolean)
      : ["active", "candidate"];
    const kinds = opts.kind
      ? (Array.isArray(opts.kind) ? opts.kind : opts.kind.split(","))
          .map((x) => x.trim())
          .filter(Boolean)
      : undefined;
    const filter = resolveScopeFilterForService(opts.scope ?? "all", opts.cwd);
    return s.listMemories({
      ...(filter.kind === "one"
        ? { scope: filter.scope }
        : filter.kind === "set"
          ? { scope: filter.scopes }
          : {}),
      status: status.includes("all") ? undefined : status,
      ...(kinds?.length ? { kind: kinds } : {}),
      limit: opts.limit,
      order: opts.order ?? "updated",
    });
  }

  show(
    id: string,
    history = false,
  ): { record: MemoryRecord; versions?: MemoryVersionRecord[] } | undefined {
    const s = this.openExisting(false);
    if (!s) return undefined;
    const record = s.getMemory(id);
    if (!record) return undefined;
    return history ? { record, versions: s.getVersions(id) } : { record };
  }

  save(input: SaveMemoryInput): SaveMemoryResult {
    const settings = this.settings();
    if (!settings.enabled)
      throw new Error("记忆系统已关闭（memory.enabled=false），不能写入记忆。");
    const text = input.text.trim();
    if (text.length < 4 || text.length > 500) throw new Error("记忆正文需 4–500 字。");
    if (!assertValidKind(input.kind)) throw new Error(`无效的 kind：${input.kind}`);
    const why = input.why.trim();
    if (!why) throw new Error("缺少 why（为什么保存这条记忆）。");
    if (why.length > 300) throw new Error("why 最多 300 字。");
    const quote = input.quote.trim();
    if (!quote) throw new Error("缺少 quote（来源原话或对话摘录）。");
    if (quote.length > 2000) throw new Error("quote 最多 2000 字。");
    // 设计 §6.2：不传 scope 时优先当前项目；没有 cwd 才落到 global。
    const scope = resolveScope(input.scope, input.cwd);
    const origin = input.confirmed
      ? "user"
      : input.origin !== undefined
        ? assertValidOrigin(input.origin)
          ? input.origin
          : "inferred"
        : "inferred";
    const status: MemoryStatus = input.confirmed ? "active" : "candidate";
    if (input.turnId !== undefined && (!Number.isInteger(input.turnId) || input.turnId <= 0)) {
      throw new Error("turn_id 必须是正整数。");
    }
    const evidence: EvidenceInput[] = [
      input.turnId !== undefined
        ? deriveSaveEvidence(this.accountDir, input.turnId, quote, this.nowFn())
        : {
            ...(input.sessionId ? { session_id: input.sessionId } : {}),
            quote,
            ...(input.sessionId ? { verified: 0, source_at: this.nowFn() } : {}),
          },
    ];
    // 尽量在创建数据库前完成可判定的校验，避免失败留下空库。
    if (input.replaces && !this.exists()) {
      throw new Error(`要替代的记忆不存在：${input.replaces}`);
    }
    const s = this.openWritable();
    const meta = {
      actor: input.actor ?? "agent",
      reason: input.replaces ? `replaces ${input.replaces}` : why,
    };
    return s.transaction(() => {
      let replaced: MemoryRecord | undefined;
      if (input.replaces) {
        const old = s.getMemory(input.replaces);
        if (!old) throw new Error(`要替代的记忆不存在：${input.replaces}`);
        if (old.status === "archived") throw new Error(`不能替代已归档的记忆：${input.replaces}`);
        // 若正文和旧项完全相同，直接更新旧项，避免 createMemory 先判重导致自我替代。
        if (s.findDuplicate(scope, text)?.id === old.id) {
          const updated = s.updateMemory(
            old.id,
            { text, kind: input.kind as MemoryKind, origin, status, why, evidence },
            meta,
          );
          return { record: updated, duplicate: false, replaced: updated, similar: [] };
        }
        const created = s.supersedeMemory(
          old.id,
          { text, kind: input.kind as MemoryKind, scope, status, origin, why, evidence },
          meta,
        );
        replaced = created.replaced;
        return {
          record: created.record,
          duplicate: false,
          ...(replaced ? { replaced } : {}),
          similar: [],
        };
      }
      const created = s.createMemory(
        { text, kind: input.kind as MemoryKind, scope, status, origin, why, evidence },
        meta,
      );
      const similar = created.duplicate
        ? []
        : searchMemories(s, { query: text, scope, status: ["active", "candidate"], limit: 4 })
            .items.filter((m) => m.id !== created.record.id)
            .map((m) => ({
              id: m.id,
              text: m.text,
              kind: m.kind,
              scope: m.scope,
              status: m.status,
            }));
      return { record: created.record, duplicate: created.duplicate, similar };
    });
  }

  forget(id: string, reason = "用户要求忘记", actor = "agent"): MemoryRecord {
    if (!this.settings().enabled)
      throw new Error("记忆系统已关闭（memory.enabled=false），不能修改记忆。");
    const s = this.openExisting(true);
    if (!s) throw new Error(`记忆不存在：${id}`);
    const rec = s.getMemory(id);
    if (!rec) throw new Error(`记忆不存在：${id}`);
    if (rec.status === "archived") throw new Error(`记忆已经归档：${id}`);
    return s.archiveMemory(id, { actor, reason }, "forget");
  }

  export(opts: {
    format?: MemoryExportFormat;
    scope?: string;
    cwd?: string;
    status?: string;
    kind?: string;
    history?: boolean;
    limit?: number;
    out?: string;
    /** MCP 安全模式：只允许写到账号导出目录，不接受任意路径。 */
    safeDirOnly?: boolean;
  }): {
    format: MemoryExportFormat;
    count: number;
    text: string;
    path?: string;
    bytes: number;
    filters: unknown;
  } {
    const s = this.openExisting(false);
    if (!s) throw new Error("还没有记忆库；先保存记忆或等待每日整理。");
    if (opts.safeDirOnly && opts.out && opts.out !== "-") {
      const resolved = nodePath.resolve(opts.out);
      const base = nodePath.resolve(this.exportDir) + nodePath.sep;
      if (!resolved.startsWith(base)) throw new Error("MCP 导出只能写到账号导出目录。");
    }
    const history = opts.history === true;
    const status = opts.status ?? (history ? undefined : "active,candidate");
    const baseOpts = {
      format: opts.format ?? "md",
      scope: opts.scope ?? "all",
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(status ? { status } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
      history,
      ...(opts.limit ? { limit: opts.limit } : {}),
      // 导出只用账号目录名（哈希标签），不把 owner / 微信 id 写进快照。
      account: nodePath.basename(this.accountDir),
      now: this.nowFn(),
    };
    if (opts.out === "-") {
      const r = renderMemoryExport(s, baseOpts);
      return { ...r, bytes: Buffer.byteLength(r.text, "utf-8") };
    }
    const r = writeMemoryExport(s, this.exportDir, {
      ...baseOpts,
      ...(opts.out ? { out: opts.out } : {}),
    });
    return r;
  }

  versions(id: string): MemoryVersionRecord[] {
    const s = this.openExisting(false);
    if (!s) return [];
    return s.getVersions(id);
  }

  rollbackMemory(id: string, toVersion: number, actor = "cli", reason?: string): MemoryRecord {
    if (!this.settings().enabled)
      throw new Error("记忆系统已关闭（memory.enabled=false），不能回滚记忆。");
    const s = this.openWritable();
    return s.rollbackMemory(id, toVersion, actor, reason);
  }

  rollbackJob(jobId: string, actor = "cli", dryRun = false) {
    if (!this.settings().enabled && !dryRun)
      throw new Error("记忆系统已关闭（memory.enabled=false），不能回滚任务。");
    const s = this.openWritable();
    return s.rollbackJob(jobId, actor, { dryRun });
  }

  purge(id: string): boolean {
    if (!this.settings().enabled)
      throw new Error("记忆系统已关闭（memory.enabled=false），不能永久删除记忆。");
    const s = this.openWritable();
    return s.purgeMemory(id);
  }

  status(): MemoryStatusReport {
    const settings = this.settings();
    const exists = this.exists();
    // status 是只读查询：不得为了统计顺手建空库。
    const s = exists ? this.store({ readOnly: true }) : undefined;
    const counts = s ? s.countMemories() : { total: 0, byStatus: {}, byKind: {}, byScope: {} };
    const jobs = s ? s.listJobs(10) : [];
    const nextDaily = settings.dailyEnabled
      ? nextRunAt(this.nowFn(), settings.dailyTime)
      : undefined;
    const nextWeekly = settings.weeklyEnabled
      ? nextRunAt(this.nowFn(), settings.weeklyTime, settings.weeklyDay)
      : undefined;
    return {
      account: this.accountKey,
      dbPath: this.dbPath,
      exists,
      ...(exists && s?.getMeta("schema_version")
        ? { schemaVersion: Number(s.getMeta("schema_version")) }
        : {}),
      counts: {
        total: Number(counts.total ?? 0),
        byStatus: counts.byStatus ?? {},
        byKind: counts.byKind ?? {},
        byScope: counts.byScope ?? {},
      },
      processedTurns: exists && s ? s.processedCount() : 0,
      ...(exists && s ? { pendingTurns: countPendingTurnsForStatus(this.accountDir, s) } : {}),
      lastJobs: jobs,
      settings,
      ...(nextDaily ? { nextDaily } : {}),
      ...(nextWeekly ? { nextWeekly } : {}),
    };
  }

  history(id: string): { record: MemoryRecord; versions: MemoryVersionRecord[] } | undefined {
    const s = this.openExisting(false);
    if (!s) return undefined;
    const record = s.getMemory(id);
    if (!record) return undefined;
    return { record, versions: s.getVersions(id) };
  }
}

function resolveScopeFilterForService(
  raw: string | undefined,
  cwd?: string,
): { kind: "all" } | { kind: "one"; scope: string } | { kind: "set"; scopes: string[] } {
  if (!raw || raw === "all") return { kind: "all" };
  if (raw === "auto") {
    const scopes = ["global"];
    const project = effectiveProjectScope(cwd);
    if (project) scopes.push(project);
    return { kind: "set", scopes };
  }
  const normalized = normalizeScope(raw);
  if (!normalized) throw new Error(`无效的 scope：${raw}`);
  const scope = normalized === "project" ? (effectiveProjectScope(cwd) ?? "global") : normalized;
  return { kind: "one", scope };
}

/** CLI 账号目录选择结果转成 MemoryService；账号隔离在调用方完成。 */
export function memoryServiceFor(accountDir: string, accountKey?: string): MemoryService {
  return new MemoryService(accountDir, accountKey);
}

/** 会话 cwd（用于默认项目作用域）。 */
export function sessionProjectScope(
  accountDir: string,
  agent: string,
  sessionId: string,
): string | undefined {
  const cwd = getSessionCwd(agent, sessionId, accountDir);
  return effectiveProjectScope(cwd);
}

export { MEMORY_STATUSES, MEMORY_SCHEMA_VERSION };
export { localDate };
