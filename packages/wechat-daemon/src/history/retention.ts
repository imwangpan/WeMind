/**
 * 记录清理：按「保留天数」和「体积上限」删旧回合（纯计算 + 少量 IO，不直接读用户配置）。
 *
 * 为什么两条策略都要：天数管「该不该留」，体积管「就算没到期也不能把磁盘撑爆」——只配一种必然有人踩坑
 * （永久保存但不管体积、或体积无限但天数很短）。
 * 为什么按「最旧优先」而不是「随机/按会话」：用户能预期「删掉的总是最早的东西」，比语义上更好解释。
 */

import fs from "node:fs";

import type { HistoryStore } from "./store.js";

/** 可选保留天数；0 = 永久。默认取 7 天（与设置页默认一致）。 */
export const RETENTION_DAY_OPTIONS = [3, 7, 14, 30, 0] as const;
export const DEFAULT_RETENTION_DAYS = 7;
/** 默认体积上限 250MB；0 = 不限制。 */
export const DEFAULT_MAX_BYTES = 250 * 1024 * 1024;
/** 自定义上限的下界：低于 1MB 连一次正常对话都放不下，属于配错而不是「省空间」。 */
export const MIN_MAX_BYTES = 1024 * 1024;
/** 单次按体积删除的批量：一次删太多会让事务变长、UI 查询被阻塞。 */
const SIZE_DELETE_BATCH = 200;

export type RetentionOptions = {
  /** 是否记录聊天（关掉后不写新记录；已有记录保留，除非手动清理）。 */
  enabled: boolean;
  /** 保留天数，0 = 永久。 */
  days: number;
  /** 体积上限，单位字节，0 = 不限制。 */
  maxBytes: number;
};

export type RetentionInput = Partial<RetentionOptions>;

export type PrunePlan = {
  options: RetentionOptions;
  /** 超期截止时间（含之前全删）；永久时 undefined。 */
  cutoffMs?: number;
  /** 已超期的回合数（不删，只报）。 */
  expiredTurns: number;
  bytes: number;
  /** 为把体积压到上限内，预计还要按最旧优先删除的回合数（只是估算，真删时按实际体积迭代）。 */
  estimatedSizeTurns: number;
  overBy: number;
};

export type PruneResult = {
  expiredTurns: number;
  sizeTurns: number;
  turnsDeleted: number;
  bytesBefore: number;
  bytesAfter: number;
  /** 体积上限删到「库都空了还是超」时为真：说明上限比单行数据还小，只能提示用户调大。 */
  cannotFit: boolean;
  /** VACUUM 后体积连续不降：文件没真的回收（如锁住/损坏），继续删也救不回来。 */
  vacuumFailed?: boolean;
};

/** 归一配置：非法值退回默认，而不是让整条功能因为一个坏数字失效。 */
export function normalizeRetention(input: RetentionInput = {}): RetentionOptions {
  const enabled = input.enabled === undefined ? true : input.enabled === true;
  const days = RETENTION_DAY_OPTIONS.includes(Number(input.days) as never)
    ? Number(input.days)
    : DEFAULT_RETENTION_DAYS;
  const rawMax = Number(input.maxBytes);
  let maxBytes: number;
  if (input.maxBytes === undefined || !Number.isFinite(rawMax)) maxBytes = DEFAULT_MAX_BYTES;
  else if (rawMax === 0) maxBytes = 0;
  else maxBytes = Math.max(Math.round(rawMax), MIN_MAX_BYTES);
  return { enabled, days, maxBytes };
}

/** 库体积：主文件 + WAL + SHM（只看主文件会在 WAL 里堆几十 MB 时误判）。 */
export function historySizeBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += fs.statSync(`${dbPath}${suffix}`).size;
    } catch {
      /* 文件不存在：这部分就是 0 */
    }
  }
  return total;
}

/** 只读预览：给 CLI/UI 显示「将删多少」，不产生副作用。 */
export function planPrune(
  store: HistoryStore,
  input: RetentionInput,
  now: number = Date.now(),
): PrunePlan {
  const options = normalizeRetention(input);
  const cutoffMs = options.days > 0 ? now - options.days * 86_400_000 : undefined;
  const expiredTurns = cutoffMs === undefined ? 0 : store.countTurnsBefore(cutoffMs);
  const bytes = historySizeBytes(store.path);
  const overBy = options.maxBytes > 0 && bytes > options.maxBytes ? bytes - options.maxBytes : 0;
  // 用「平均每回合字节」粗估还要删多少：比「删一条算一次体积」便宜，真删时以实测为准。
  const remaining = Math.max(store.countTurns() - expiredTurns, 0);
  const estimatedSizeTurns =
    overBy > 0 && remaining > 0
      ? Math.min(
          Math.ceil(overBy / Math.max(bytes / Math.max(store.countTurns(), 1), 1)),
          remaining,
        )
      : 0;
  const plan: PrunePlan = {
    options,
    expiredTurns,
    bytes,
    estimatedSizeTurns,
    overBy,
  };
  if (cutoffMs !== undefined) plan.cutoffMs = cutoffMs;
  return plan;
}

/**
 * 真删：先按天数，再按体积（最旧优先，迭代到低于上限或库空）。
 * 全部在各自事务里完成；最后 VACUUM + checkpoint，让文件真的变小。
 */
export function pruneNow(
  store: HistoryStore,
  input: RetentionInput,
  now: number = Date.now(),
): PruneResult {
  const options = normalizeRetention(input);
  const bytesBefore = historySizeBytes(store.path);
  let eventsDeleted = 0;
  let expiredTurns = 0;
  let sizeTurns = 0;

  if (options.days > 0) {
    const cutoff = now - options.days * 86_400_000;
    const r = store.deleteTurnsBefore(cutoff);
    expiredTurns = r.turns;
    eventsDeleted += r.events;
  }

  let cannotFit = false;
  let vacuumFailed = false;
  if (options.maxBytes > 0 && historySizeBytes(store.path) > options.maxBytes) {
    // 迭代：删一批 → 重新量体积。WAL 不缩小是常态，所以每批都 checkpoint，否则永远判断「还超」。
    let stagnant = 0;
    let lastBytes = historySizeBytes(store.path);
    for (let guard = 0; guard < 10_000; guard++) {
      const removed = store.deleteOldestTurns(SIZE_DELETE_BATCH);
      if (removed.turns === 0) {
        cannotFit = historySizeBytes(store.path) > options.maxBytes;
        break;
      }
      sizeTurns += removed.turns;
      eventsDeleted += removed.events;
      store.vacuum();
      const bytesNow = historySizeBytes(store.path);
      if (bytesNow <= options.maxBytes) break;
      // vacuum 连续两个批次都不回收（文件锁/异常被吞）就停：再删只会把数据删光还不达标。
      stagnant = bytesNow >= lastBytes ? stagnant + 1 : 0;
      lastBytes = bytesNow;
      if (stagnant >= 2) {
        cannotFit = true;
        vacuumFailed = true;
        break;
      }
    }
  }

  if (expiredTurns > 0 || sizeTurns > 0) store.vacuum();

  return {
    expiredTurns,
    sizeTurns,
    turnsDeleted: expiredTurns + sizeTurns,
    bytesBefore,
    bytesAfter: historySizeBytes(store.path),
    cannotFit,
    ...(vacuumFailed ? { vacuumFailed: true } : {}),
  };
}

/** 人类可读的结果串（CLI 直接打印；记录在日志里也只有这一行）。 */
export function describePrune(r: PruneResult): string {
  const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)}MB`;
  const parts: string[] = [];
  if (r.expiredTurns > 0) parts.push(`过期 ${r.expiredTurns} 轮`);
  if (r.sizeTurns > 0) parts.push(`超体积删 ${r.sizeTurns} 轮`);
  if (parts.length === 0) return `无需清理（${mb(r.bytesAfter)}）。`;
  const tail = r.vacuumFailed
    ? "；删除后文件没能回收（可能被占用），已停止继续删"
    : r.cannotFit
      ? "；已达上限但仍超，请调大体积上限"
      : "";
  return `清理了${parts.join("、")}：${mb(r.bytesBefore)} → ${mb(r.bytesAfter)}${tail}。`;
}

/** 配置的人类可读描述：`保留 7 天 · 上限 250MB · 已开启`。 */
export function describeRetention(o: RetentionOptions): string {
  const days = o.days === 0 ? "永久" : `保留 ${o.days} 天`;
  const size = o.maxBytes === 0 ? "不限体积" : `上限 ${(o.maxBytes / 1024 / 1024).toFixed(0)}MB`;
  return `${o.enabled ? "记录已开启" : "记录已关闭"} · ${days} · ${size}`;
}
