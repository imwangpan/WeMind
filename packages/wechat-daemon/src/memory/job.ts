/**
 * 每日整理 / 每周复盘任务：逐回合台账、批次输入、独立后台 Agent、确定性校验、
 * 事务内应用 ops + 标记 processed、任务记录与锁。
 *
 * 不把聊天记录当指令；Agent 不可用或输出不合法时只记录任务失败，不影响聊天。
 */

import fs from "node:fs";
import path from "node:path";
import { readWechatSettings } from "../agents/config/wechat-settings.js";
import { getSessionCwd } from "../agents/config/session-cwd.js";
import { openHistoryForRead } from "../history/query.js";
import { effectiveProjectScope } from "./service.js";
import { runMemoryAgent } from "./agent.js";
import {
  buildDailyPrompt,
  buildRetryPrompt,
  buildWeeklyPrompt,
  type PromptTurn,
} from "./prompts.js";
import {
  applyPreparedOps,
  deterministicDedupe,
  emptyCounts,
  OpsValidationError,
  parseAgentJson,
  prepareOps,
  type OpsContext,
  type OpsCounts,
  type TurnContext,
} from "./ops.js";
import { normalizeScope, GLOBAL_SCOPE } from "./scope.js";
import { MemoryStore, memoryDbPath, memoryTmpDir, newJobId } from "./store.js";
import type { MemoryJobRecord, MemoryRecord } from "./types.js";

export type MemoryRunnerResult = {
  ok: boolean;
  reply?: string;
  detail?: string;
  agent?: string;
  model?: string;
  ms?: number;
};

export type MemoryRunner = (
  accountDir: string,
  prompt: string,
  timeoutMs?: number,
) => Promise<MemoryRunnerResult>;

export type JobLog = (level: "info" | "warn" | "error", ...args: unknown[]) => void;

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_TURNS = 40;
const BATCH_CHARS = 60_000;
const MAX_BATCHES = 10;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const WEEKLY_MAX_RECORDS = 150;
const FAIL_SKIP_AFTER = 3;

type RawTurnRow = {
  id: number;
  session_id: string;
  agent: string;
  input_text: string | null;
  sent_text: string | null;
  started_at: number | null;
  ended_at: number | null;
  status: string | null;
  error: string | null;
};

function textOf(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function readEventsText(history: ReturnType<typeof openHistoryForRead>, turnId: number): string {
  if (!history) return "";
  try {
    const rows = history.query<{ type: string; text?: string | null; detail?: string | null }>(
      "SELECT type, text, detail FROM chat_events WHERE turn_id = ? ORDER BY seq ASC LIMIT 120",
      turnId,
    );
    const parts: string[] = [];
    let total = 0;
    for (const r of rows) {
      const t =
        `${r.type === "tool" ? "工具" : r.type}: ${textOf(r.text)} ${textOf(r.detail)}`.trim();
      if (!t || t.length < 4) continue;
      const left = 2500 - total;
      if (left <= 0) break;
      parts.push(t.slice(0, left));
      total += Math.min(t.length, left) + 1;
    }
    return parts.join("\n");
  } catch {
    return "";
  }
}

/** 读取未处理的已结束回合（按 id 升序，最多 40 回合 / 60K 字符）。 */
export function fetchPendingTurns(
  accountDir: string,
  store: MemoryStore,
  opts: { maxTurns?: number; maxChars?: number } = {},
): { turns: TurnContext[]; rawIds: Array<{ turn_id: number; session_id: string }> } {
  const history = openHistoryForRead(accountDir);
  if (!history) return { turns: [], rawIds: [] };
  try {
    const processed = store.processedTurnIds();
    const maxTurns = opts.maxTurns ?? BATCH_TURNS;
    const maxChars = opts.maxChars ?? BATCH_CHARS;
    const turns: TurnContext[] = [];
    const rawIds: Array<{ turn_id: number; session_id: string }> = [];
    let chars = 0;
    let lastId = 0;
    let exhausted = false;
    // 按 id 分页扫描，不能先 LIMIT 5000 再过滤已处理回合（否则第 5001 条以后永远轮不到）。
    while (!exhausted && turns.length < maxTurns) {
      const page = history.query<RawTurnRow>(
        `SELECT id, session_id, agent, input_text, sent_text, started_at, ended_at, status, error
         FROM chat_turns WHERE ended_at IS NOT NULL AND id > ? ORDER BY id ASC LIMIT 500`,
        lastId,
      );
      if (!page.length) break;
      if (page.length < 500) exhausted = true;
      for (const r of page) {
        lastId = Number(r.id);
        if (processed.has(Number(r.id))) continue;
        if (turns.length >= maxTurns) break;
        const inputText = textOf(r.input_text).trim();
        const sentText = textOf(r.sent_text).trim();
        if (!inputText && !sentText) {
          rawIds.push({ turn_id: Number(r.id), session_id: r.session_id });
          continue;
        }
        const size = inputText.length + sentText.length;
        if (turns.length > 0 && chars + size > maxChars) {
          exhausted = true;
          break;
        }
        const eventsText = readEventsText(history, Number(r.id));
        const cwd = getSessionCwd(r.agent, r.session_id, accountDir);
        const projectScope = effectiveProjectScope(cwd);
        turns.push({
          turnId: Number(r.id),
          sessionId: r.session_id,
          agent: r.agent,
          inputText,
          sentText,
          eventsText,
          startedAt: Number(r.started_at ?? 0),
          ...(projectScope ? { projectScope } : {}),
        });
        rawIds.push({ turn_id: Number(r.id), session_id: r.session_id });
        chars += size + eventsText.length;
      }
    }
    return { turns, rawIds };
  } finally {
    try {
      history.close();
    } catch {
      /* ignore */
    }
  }
}

/** 待处理回合数（只读，不创建记忆库/聊天库）。 */
export function countPendingTurns(accountDir: string, processed: Set<number>): number | undefined {
  const history = openHistoryForRead(accountDir);
  if (!history) return undefined;
  try {
    let n = 0;
    let lastId = 0;
    // 分页计数，不设总上限。
    for (;;) {
      const rows = history.query<{ id: number }>(
        "SELECT id FROM chat_turns WHERE ended_at IS NOT NULL AND id > ? ORDER BY id ASC LIMIT 500",
        lastId,
      );
      if (!rows.length) break;
      for (const r of rows) {
        lastId = Number(r.id);
        if (!processed.has(lastId)) n += 1;
      }
      if (rows.length < 500) break;
    }
    return n;
  } finally {
    try {
      history.close();
    } catch {
      /* ignore */
    }
  }
}

function pruneGoneProcessed(accountDir: string, store: MemoryStore): void {
  const history = openHistoryForRead(accountDir);
  if (!history) return;
  try {
    const rows = history.query<{ id: number }>("SELECT id FROM chat_turns");
    store.pruneProcessedTurns(new Set(rows.map((r) => Number(r.id))));
  } catch {
    /* 清理失败不影响主流程 */
  } finally {
    try {
      history.close();
    } catch {
      /* ignore */
    }
  }
}

function toPromptTurn(t: TurnContext): PromptTurn {
  return {
    session_id: t.sessionId,
    turn_id: t.turnId,
    agent: t.agent,
    ...(t.projectScope ? { scope: t.projectScope } : {}),
    started_at: new Date(t.startedAt || Date.now()).toISOString(),
    input_text: t.inputText,
    sent_text: t.sentText,
    events_text: t.eventsText,
  };
}

function scopeAllowedForTurns(turns: TurnContext[]): Set<string> {
  const set = new Set<string>([GLOBAL_SCOPE]);
  for (const t of turns) if (t.projectScope) set.add(t.projectScope);
  return set;
}

function recordsForScopes(store: MemoryStore, scopes: Set<string>, limit = 150): MemoryRecord[] {
  const ordered = [GLOBAL_SCOPE, ...[...scopes].filter((s) => s !== GLOBAL_SCOPE)];
  const lists = ordered.map((scope) =>
    store.listMemories({ scope, status: ["active", "candidate"], limit, order: "updated" }),
  );
  const out: MemoryRecord[] = [];
  // 按作用域轮流取，避免 global 占满 150 条后项目记忆完全被挤掉。
  for (let i = 0; out.length < limit; i++) {
    let added = false;
    for (const list of lists) {
      if (i < list.length) {
        out.push(list[i]);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return out;
}

type AgentJsonArgs = {
  accountDir: string;
  prompt: string;
  ctx: OpsContext;
  runner: MemoryRunner;
  store: MemoryStore;
  timeoutMs: number;
  tmpDir?: string;
};

async function askAgentAndPrepare(args: AgentJsonArgs): Promise<{
  prepared: ReturnType<typeof prepareOps>;
  result: MemoryRunnerResult;
}> {
  const { accountDir, prompt, ctx, runner, store, timeoutMs, tmpDir } = args;
  let currentPrompt = prompt;
  let lastIssues: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) currentPrompt = `${prompt}\n\n${buildRetryPrompt(lastIssues)}`;
    const result = await runner(accountDir, currentPrompt, timeoutMs);
    if (!result.ok) {
      throw new Error(`后台记忆 Agent 不可用：${result.detail || "未知原因"}`);
    }
    const reply = result.reply ?? "";
    if (tmpDir) {
      try {
        fs.mkdirSync(tmpDir, { recursive: true });
        fs.writeFileSync(path.join(tmpDir, `ops.attempt-${attempt + 1}.json`), reply, "utf-8");
      } catch {
        /* 调试文件写失败不影响任务 */
      }
    }
    try {
      const json = parseAgentJson(reply);
      const rawOps = json.ops ?? [];
      const prepared = prepareOps(store, rawOps, ctx);
      return { prepared, result };
    } catch (e) {
      const issues =
        e instanceof OpsValidationError ? e.issues : [String((e as Error)?.message ?? e)];
      lastIssues = issues;
    }
  }
  throw new OpsValidationError(lastIssues.length ? lastIssues : ["输出校验失败"]);
}

function runLocked(
  store: MemoryStore,
  owner: string,
  now: number,
  fn: () => Promise<void>,
): Promise<boolean> {
  if (!store.acquireLock(owner, now, LOCK_STALE_MS)) return Promise.resolve(false);
  const heartbeat = setInterval(() => store.refreshLock(owner), 5 * 60 * 1000);
  heartbeat.unref?.();
  return fn()
    .then(() => true)
    .finally(() => {
      clearInterval(heartbeat);
      store.releaseLock(owner);
    });
}

export type JobSkipReason = "disabled" | "no-pending" | "locked" | "error";

export type DailyRunResult = {
  job: MemoryJobRecord;
  ran: true;
  counts: OpsCounts;
  turns: number;
  batches: number;
  error?: string;
};

export type DailyJobOutcome = DailyRunResult | { ran: false; reason: JobSkipReason };

function uniqueTurns(
  rows: Array<{ turn_id: number; session_id: string }>,
): Array<{ turn_id: number; session_id: string }> {
  const map = new Map<number, { turn_id: number; session_id: string }>();
  for (const r of rows) if (!map.has(r.turn_id)) map.set(r.turn_id, r);
  return [...map.values()];
}

function addCounts(target: OpsCounts, delta: OpsCounts): void {
  for (const key of Object.keys(target) as Array<keyof OpsCounts>) target[key] += delta[key];
}

function cleanupOldMemoryTmp(accountDir: string, now: number): void {
  const base = path.join(accountDir, "memory", "tmp");
  try {
    for (const name of fs.readdirSync(base)) {
      const full = path.join(base, name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > DAY_MS) fs.rmSync(full, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录不存在 */
  }
}

/** 每日整理一批/多批未处理回合。没有待处理回合时不创建任务、不调 Agent。 */
export async function runDailyJob(
  accountDir: string,
  opts: {
    account?: string;
    runner?: MemoryRunner;
    now?: number;
    log?: JobLog;
    maxBatches?: number;
    timeoutMs?: number;
    store?: MemoryStore;
  } = {},
): Promise<DailyJobOutcome> {
  const now = opts.now ?? Date.now();
  const log = opts.log ?? (() => {});
  const settings = readWechatSettings(accountDir).settings.memory;
  if (!settings.enabled || !settings.dailyEnabled) return { ran: false, reason: "disabled" };
  cleanupOldMemoryTmp(accountDir, now);
  const runner = opts.runner ?? runMemoryAgent;
  const store =
    opts.store ?? new MemoryStore(memoryDbPath(accountDir), { now: () => opts.now ?? Date.now() });
  const ownStore = !opts.store;
  const owner = `daily-${process.pid}-${now}`;
  const counts = emptyCounts();
  let job: MemoryJobRecord | undefined;
  let turnsDone = 0;
  let batches = 0;
  let ran = false;
  let skippedBatches = 0;
  let lastError: string | undefined;

  const first = fetchPendingTurns(accountDir, store);
  if (!first.turns.length && !first.rawIds.length) {
    // 只清理聊天库里已经不存在的台账（不处理无待办时的空库创建由上层调度避免）
    try {
      pruneGoneProcessed(accountDir, store);
    } catch {
      /* ignore */
    }
    if (ownStore) store.close();
    return { ran: false, reason: "no-pending" };
  }

  try {
    const locked = await runLocked(store, owner, now, async () => {
      ran = true;
      const jobId = newJobId("daily");
      store.createJob({
        id: jobId,
        type: "daily",
        status: "running",
        started_at: now,
        agent: null,
        model: null,
        counts_json: JSON.stringify(counts),
        error: null,
      });
      job = store.getJob(jobId);
      const maxBatches = opts.maxBatches ?? MAX_BATCHES;
      const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
      for (let b = 0; b < maxBatches; b++) {
        const batch = fetchPendingTurns(accountDir, store);
        if (!batch.turns.length && !batch.rawIds.length) break;
        // 纯空文本回合直接标记 skipped，不调用 Agent。
        if (!batch.turns.length) {
          const nextTurnsDone = turnsDone + batch.rawIds.length;
          store.transaction(() => {
            store.markProcessed(batch.rawIds, jobId, "skipped", Date.now());
            store.updateJob(jobId, {
              turn_count: nextTurnsDone,
              counts_json: JSON.stringify(counts),
            });
          });
          turnsDone = nextTurnsDone;
          continue;
        }
        const turns = batch.turns;
        const batchTurns = uniqueTurns([
          ...batch.rawIds,
          ...turns.map((t) => ({ turn_id: t.turnId, session_id: t.sessionId })),
        ]);
        const retryKey = `daily-batch-retry:${batchTurns[0]?.turn_id ?? 0}`;
        const allowedScopes = scopeAllowedForTurns(turns);
        const memories = recordsForScopes(store, allowedScopes, 150);
        const prompt = buildDailyPrompt({
          account: opts.account ?? accountDir,
          turns: turns.map(toPromptTurn),
          memories,
        });
        const tmpDir = path.join(memoryTmpDir(accountDir, jobId), `batch-${b + 1}`);
        const ctx: OpsContext = {
          mode: "daily",
          jobId,
          actor: "job:daily",
          turns: new Map(turns.map((t) => [t.turnId, t])),
          allowedScopes,
          allowedOps: new Set(["create", "update", "supersede", "archive", "forget"]),
        };
        try {
          try {
            fs.mkdirSync(tmpDir, { recursive: true });
            fs.writeFileSync(
              path.join(tmpDir, `input.batch-${b + 1}.json`),
              JSON.stringify(
                { account: opts.account ?? accountDir, turns: turns.map(toPromptTurn), memories },
                null,
                2,
              ),
              "utf-8",
            );
          } catch {
            /* ignore */
          }
          const { prepared, result } = await askAgentAndPrepare({
            accountDir,
            prompt,
            ctx,
            runner,
            store,
            timeoutMs,
            tmpDir,
          });
          const nextCounts = { ...counts };
          const batchCounts = emptyCounts();
          const nextTurnsDone = turnsDone + batchTurns.length;
          store.transaction(() => {
            applyPreparedOps(store, prepared, ctx, batchCounts);
            addCounts(nextCounts, batchCounts);
            const outcome = prepared.length ? "done" : "skipped";
            store.markProcessed(batchTurns, jobId, outcome, Date.now());
            store.updateJob(jobId, {
              turn_count: nextTurnsDone,
              counts_json: JSON.stringify(nextCounts),
              agent: result.agent ?? null,
              model: result.model ?? null,
            });
            store.deleteMeta(retryKey);
          });
          addCounts(counts, batchCounts);
          turnsDone = nextTurnsDone;
          batches += 1;
        } catch (e) {
          const message = String((e as Error)?.message ?? e);
          const previous = Number(store.getMeta(retryKey) ?? 0) || 0;
          const attempts = previous + 1;
          try {
            store.setMeta(retryKey, String(attempts));
          } catch {
            /* ignore */
          }
          log("warn", `每日记忆整理批次失败（${attempts}/${FAIL_SKIP_AFTER}）：${message}`);
          if (attempts >= FAIL_SKIP_AFTER) {
            // 同一批连续失败多次：标记跳过避免堵死后续；错误留在任务记录。
            store.transaction(() => {
              store.markProcessed(batchTurns, jobId, "skipped", Date.now());
              store.deleteMeta(retryKey);
            });
            turnsDone += batchTurns.length;
            skippedBatches += 1;
            lastError = message;
            continue;
          }
          // 校验/Agent 失败：本批不标记，等下次定时/启动重试。
          throw e;
        } finally {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            /* ignore */
          }
        }
      }
      const finalStatus =
        skippedBatches > 0 ? "skipped" : batches > 0 || turnsDone > 0 ? "done" : "skipped";
      store.updateJob(jobId, {
        status: finalStatus,
        finished_at: Date.now(),
        turn_count: turnsDone,
        counts_json: JSON.stringify(counts),
        ...(lastError ? { error: lastError.slice(0, 1000) } : {}),
      });
      pruneGoneProcessed(accountDir, store);
      if (job) job = store.getJob(job.id) ?? job;
    });
    if (!locked) return { ran: false, reason: "locked" };
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    if (job) {
      try {
        store.updateJob(job.id, {
          status: "failed",
          finished_at: Date.now(),
          error: message,
          turn_count: turnsDone,
          counts_json: JSON.stringify(counts),
        });
        job = store.getJob(job.id) ?? job;
      } catch {
        /* ignore */
      }
    }
    log("warn", `每日记忆整理失败：${message}`);
  } finally {
    if (ownStore) store.close();
  }
  if (!ran || !job) return { ran: false, reason: ran ? "error" : "no-pending" };
  return {
    job,
    ran: true,
    counts,
    turns: turnsDone,
    batches,
    ...(job.error ? { error: job.error } : {}),
  };
}

export type WeeklyRunResult = {
  job: MemoryJobRecord;
  ran: true;
  counts: OpsCounts;
  scopes: string[];
  error?: string;
};

export type WeeklyJobOutcome = WeeklyRunResult | { ran: false; reason: JobSkipReason };

/** 每周复盘：按作用域全量整理，先确定性去重，再让后台 Agent 合并/更新/归档/提升。 */
export async function runWeeklyJob(
  accountDir: string,
  opts: {
    account?: string;
    runner?: MemoryRunner;
    now?: number;
    log?: JobLog;
    timeoutMs?: number;
    store?: MemoryStore;
  } = {},
): Promise<WeeklyJobOutcome> {
  const now = opts.now ?? Date.now();
  const log = opts.log ?? (() => {});
  const settings = readWechatSettings(accountDir).settings.memory;
  if (!settings.enabled || !settings.weeklyEnabled) return { ran: false, reason: "disabled" };
  cleanupOldMemoryTmp(accountDir, now);
  const runner = opts.runner ?? runMemoryAgent;
  const store =
    opts.store ?? new MemoryStore(memoryDbPath(accountDir), { now: () => opts.now ?? Date.now() });
  const ownStore = !opts.store;
  const owner = `weekly-${process.pid}-${now}`;
  const counts = emptyCounts();
  let job: MemoryJobRecord | undefined;
  let ran = false;
  const scopesDone: string[] = [];
  const errors: string[] = [];

  const existingRecs = store.listMemories({
    status: ["active", "candidate"],
    limit: 100000,
    order: "updated",
  });
  if (!existingRecs.length) {
    if (ownStore) store.close();
    return { ran: false, reason: "no-pending" };
  }

  try {
    const locked = await runLocked(store, owner, now, async () => {
      ran = true;
      const jobId = newJobId("weekly");
      store.createJob({
        id: jobId,
        type: "weekly",
        status: "running",
        started_at: now,
        agent: null,
        model: null,
        counts_json: JSON.stringify(counts),
        error: null,
      });
      job = store.getJob(jobId);
      const scopes = [...new Set(existingRecs.map((r) => r.scope))].sort();
      const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
      for (const scope of scopes) {
        if (!normalizeScope(scope)) continue;
        // 1) 确定性去重（不改正文，只合并完全相同的规范化文本）。
        const dedupeCounts = emptyCounts();
        store.transaction(() => {
          const ctx: OpsContext = {
            mode: "weekly",
            jobId,
            actor: "job:weekly",
            turns: new Map(),
            allowedScopes: new Set([scope]),
            allowedOps: new Set(),
            existing: [],
          };
          deterministicDedupe(store, scope, ctx, dedupeCounts);
        });
        addCounts(counts, dedupeCounts);
        const allRecords = store.listMemories({
          scope,
          status: ["active", "candidate"],
          limit: 100000,
          order: "updated",
        });
        if (!allRecords.length) continue;
        // 2) 按 kind 分片，每片最多 WEEKLY_MAX_RECORDS 条，保证旧记录不会永远轮不到。
        const byKind = new Map<string, MemoryRecord[]>();
        for (const r of allRecords) {
          const list = byKind.get(r.kind) ?? [];
          list.push(r);
          byKind.set(r.kind, list);
        }
        const chunks: MemoryRecord[][] = [];
        for (const kind of [...byKind.keys()].sort()) {
          const list = byKind.get(kind)!;
          for (let i = 0; i < list.length; i += WEEKLY_MAX_RECORDS) {
            chunks.push(list.slice(i, i + WEEKLY_MAX_RECORDS));
          }
        }
        for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
          const records = chunks[chunkIdx];
          const prompt = buildWeeklyPrompt({
            account: opts.account ?? accountDir,
            scope,
            memories: records,
          });
          const safeScope = scope.replace(/[^a-zA-Z0-9._-]+/g, "_");
          const tmpDir = path.join(
            memoryTmpDir(accountDir, jobId),
            `scope-${safeScope}-chunk-${chunkIdx + 1}`,
          );
          const ctx: OpsContext = {
            mode: "weekly",
            jobId,
            actor: "job:weekly",
            turns: new Map(),
            allowedScopes: new Set([scope]),
            allowedOps: new Set([
              "create",
              "update",
              "supersede",
              "merge",
              "archive",
              "forget",
              "promote",
            ]),
            existing: records,
          };
          try {
            const { prepared, result } = await askAgentAndPrepare({
              accountDir,
              prompt,
              ctx,
              runner,
              store,
              timeoutMs,
              tmpDir,
            });
            const batchCounts = emptyCounts();
            const nextCounts = { ...counts };
            store.transaction(() => {
              applyPreparedOps(store, prepared, ctx, batchCounts);
              addCounts(nextCounts, batchCounts);
              store.updateJob(jobId, {
                counts_json: JSON.stringify(nextCounts),
                agent: result.agent ?? null,
                model: result.model ?? null,
              });
            });
            addCounts(counts, batchCounts);
            if (!scopesDone.includes(scope)) scopesDone.push(scope);
          } catch (e) {
            const msg = `[${scope} #${chunkIdx + 1}] ${String((e as Error)?.message ?? e)}`;
            errors.push(msg);
            log("warn", `每周记忆复盘作用域分片失败：${msg}`);
          } finally {
            try {
              fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch {
              /* ignore */
            }
          }
        }
      }
      store.updateJob(jobId, {
        status: errors.length ? "failed" : "done",
        finished_at: Date.now(),
        counts_json: JSON.stringify(counts),
        ...(errors.length ? { error: errors.join("\n").slice(0, 1000) } : {}),
      });
      if (job) job = store.getJob(job.id) ?? job;
    });
    if (!locked) return { ran: false, reason: "locked" };
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    if (job) {
      try {
        store.updateJob(job.id, {
          status: "failed",
          finished_at: Date.now(),
          error: message,
          counts_json: JSON.stringify(counts),
        });
        job = store.getJob(job.id) ?? job;
      } catch {
        /* ignore */
      }
    }
    log("warn", `每周记忆复盘失败：${message}`);
  } finally {
    if (ownStore) store.close();
  }
  if (!ran || !job) return { ran: false, reason: ran ? "error" : "no-pending" };
  return {
    job,
    ran: true,
    counts,
    scopes: scopesDone,
    ...(errors.length ? { error: errors.join("\n") } : {}),
  };
}

export const MEMORY_DAY_MS = DAY_MS;
