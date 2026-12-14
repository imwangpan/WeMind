/**
 * 增量写缓冲：把「每条事件都同步落库」换成「事件攒一批、合并事务写」。
 *
 * 为什么回合行仍然同步写：一行 insert 成本极低，但它是「这轮开始了」的唯一凭证——崩溃后靠它能发现自己断了；
 * 而工具事件一轮几十上百条，逐条事务会把文件系统打满，所以只对事件做缓冲。
 * 为什么所有写错误都吞掉：聊天记录是旁路能力，记录库坏了绝不能让用户的对话失败（设计第 7 节）。
 */

import fs from "node:fs";

import { createLogger } from "@wemind/wechat-ilink-core";

import { describePrune, normalizeRetention, pruneNow, type RetentionInput } from "./retention.js";
import {
  HistoryStore,
  historyDbPath,
  type EventRow,
  type TurnFinalize,
  type TurnRow,
} from "./store.js";

const log = createLogger("wechat-daemon");

/** 事件攒到这么多条就先落一版，避免长回合里数据长期只在内存。 */
const DEFAULT_BATCH_MAX = 20;
/** 定时刷盘间隔：既让 UI 能及时看到进度，又不至于过频。 */
const DEFAULT_FLUSH_MS = 2000;
/** 清理的最低间隔：每轮都全表扫一遍纯属浪费，一小时一次足够。 */
const DEFAULT_PRUNE_INTERVAL_MS = 3600_000;

const LAST_PRUNE_KEY = "last_prune_at";

export type WriterHealth = {
  enabled: boolean;
  /** 非空表示记录不可用/已降级的原因，会出现在日志与 `chat status` 里。 */
  problem?: string;
  turns: number;
  bytes: number;
};

type PendingBatch = { turnId: number; rows: EventRow[] };

export type WriterOptions = {
  /** 忽略 `historyDbPath` 时直接指定库文件（测试用）。 */
  dbPath?: string;
  dir?: string;
  batchMax?: number;
  flushMs?: number;
  pruneIntervalMs?: number;
  now?: () => number;
};

export class HistoryWriter {
  readonly dbPath: string;
  private store?: HistoryStore;
  private problem?: string;
  private closed = false;
  private pending: PendingBatch[] = [];
  private timer?: NodeJS.Timeout;
  private readonly batchMax: number;
  private readonly flushMs: number;
  private readonly pruneIntervalMs: number;
  private readonly now: () => number;
  private failedOnce = false;

  constructor(opts: WriterOptions) {
    this.dbPath = opts.dbPath ?? historyDbPath(opts.dir ?? "");
    this.batchMax = opts.batchMax ?? DEFAULT_BATCH_MAX;
    this.flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
    this.pruneIntervalMs = opts.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** 懒打开：没配库、或打不开时只降级，不影响聊天。 */
  private open(): HistoryStore | undefined {
    if (this.closed) return undefined;
    // 降级是永久决定，先于「已打开的库」判断：否则坏库会被下一次调用原样返回、继续写。
    if (this.problem && this.failedOnce) return undefined;
    if (this.store) return this.store;
    try {
      const store = new HistoryStore(this.dbPath, this.now());
      if (store.problem) {
        // 版本过高/迁移失败属于永久问题：不保留连接，下次也别再试（保留只读浏览靠 CLI 单独入口）。
        this.problem = store.problem;
        this.failedOnce = true;
        store.close();
        log.warn(`[history] ${this.problem}，聊天记录暂停写入`);
        return undefined;
      }
      this.store = store;
      return store;
    } catch (e) {
      this.problem = `记录库打不开：${(e as Error).message}`;
      this.failedOnce = true;
      log.warn(`[history] ${this.problem}`);
      return undefined;
    }
  }

  /** 任何写操作失败只做「关库 + 记原因」，不再重试（重试会在坏库上反复打转）。 */
  private guard<T>(fn: (s: HistoryStore) => T, fallback: T): T {
    const s = this.open();
    if (!s) return fallback;
    try {
      return fn(s);
    } catch (e) {
      this.problem = `记录写入失败：${(e as Error).message}`;
      log.warn(`[history] ${this.problem}`);
      this.store?.close();
      this.store = undefined;
      this.pending = [];
      this.failedOnce = true;
      return fallback;
    }
  }

  health(): WriterHealth {
    const s = this.open();
    const bytes = s ? safeSize(this.dbPath) : 0;
    const out: WriterHealth = { enabled: Boolean(s), turns: 0, bytes };
    if (this.problem) out.problem = this.problem;
    if (s) out.turns = this.guard((st) => st.countTurns(), 0);
    return out;
  }

  beginTurn(row: TurnRow): number | undefined {
    const id = this.guard((s) => s.insertTurn(row), undefined);
    return id;
  }

  /** 事件进缓冲；达到批量或定时器触发才落库。 */
  pushEvents(turnId: number, rows: EventRow[]): void {
    if (rows.length === 0) return;
    const last = this.pending[this.pending.length - 1];
    if (last && last.turnId === turnId) last.rows.push(...rows);
    else this.pending.push({ turnId, rows: [...rows] });
    const queued = this.pending.reduce((n, b) => n + b.rows.length, 0);
    if (queued >= this.batchMax) this.flush();
    else this.armTimer();
  }

  finalize(turnId: number, patch: TurnFinalize, searchText?: string): void {
    // 收尾前先把这轮的事件清空：顺序反了会因为「先 UPDATE 后插事件」看起来像丢数据。
    this.flush();
    this.guard((s) => {
      s.finalizeTurn(turnId, patch);
      return true;
    }, false);
    if (searchText && searchText.trim()) {
      const sessionId = patch.sessionId;
      if (sessionId) {
        this.guard((s) => {
          s.insertSearchRow(turnId, sessionId, searchText);
          return true;
        }, false);
      }
    }
  }

  private armTimer(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.flushMs);
    this.timer.unref?.();
  }

  /** 落库：一批事件一个事务，检索行同批写。 */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.length === 0) return;
    const batches = this.pending;
    this.pending = [];
    this.guard((s) => {
      for (const b of batches) s.insertEvents(b.turnId, b.rows);
      return true;
    }, false);
  }

  /** 进程重启时调用：上次没走完的回合标 interrupted（不猜结果）。 */
  sweep(now: number = this.now()): number {
    return this.guard((s) => s.sweepRunningTurns(now), 0);
  }

  /** 到点才清理（默认 1 小时一次）；关记录时连清理也停（不建库、不删已有数据）。 */
  maybePrune(input: RetentionInput, opts: { force?: boolean } = {}): string | undefined {
    const options = normalizeRetention(input);
    if (!options.enabled) return undefined;
    const s = this.open();
    if (!s) return undefined;
    const now = this.now();
    const last = Number(s.metaGet(LAST_PRUNE_KEY) ?? 0);
    if (!opts.force && now - last < this.pruneIntervalMs) return undefined;
    const res = this.guard((st) => pruneNow(st, options, now), undefined);
    // 水位写在清理之后：清理中途崩了，下次启动会重新扫，不会误以为「刚清过」。
    if (res)
      this.guard((st) => {
        st.metaSet(LAST_PRUNE_KEY, String(now));
        return true;
      }, false);
    if (!res) return undefined;
    if (res.turnsDeleted > 0 || res.cannotFit) log.info(`[history] ${describePrune(res)}`);
    return describePrune(res);
  }

  close(): void {
    // 先刷再关：先置 closed 会让 flush() 里的 open() 直接返回 undefined，最后一批事件静默丢掉。
    this.flush();
    this.closed = true;
    this.store?.close();
    this.store = undefined;
  }

  /** 只读入口（导出/搜索/统计）：调用方负责不写；无库时返回 undefined。 */
  storeOrUndefined(): HistoryStore | undefined {
    return this.open();
  }
}

function safeSize(p: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += fs.statSync(`${p}${suffix}`).size;
    } catch {
      /* 缺文件即 0 */
    }
  }
  return total;
}
