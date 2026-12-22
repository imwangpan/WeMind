/**
 * 记忆后台调度：随 daemon 启动，每 60 秒检查每日/每周是否到点。
 * 触发时间只看本机时区时钟；待处理回合由逐回合台账决定（见 job.ts）。
 * 同一天不重复跑；失败保留日期标记以便下次重试（内存里退避 5 分钟）。
 */

import fs from "node:fs";

import { readWechatSettings } from "../agents/config/wechat-settings.js";
import {
  countPendingTurns,
  fetchPendingTurns,
  runDailyJob,
  runWeeklyJob,
  type JobLog,
} from "./job.js";
import { MemoryStore, memoryDbPath } from "./store.js";
import { localDate } from "./service.js";

const CHECK_MS = 60_000;
const RETRY_MS = 5 * 60_000;

type ScheduledTime = { hour: number; minute: number };

function parseTime(hhmm: string): ScheduledTime | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return undefined;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined;
  return { hour, minute };
}

function atTime(now: number, t: ScheduledTime, weekday?: number): Date {
  const d = new Date(now);
  d.setSeconds(0, 0);
  d.setHours(t.hour, t.minute, 0, 0);
  if (weekday !== undefined) d.setDate(d.getDate() - ((d.getDay() - weekday + 7) % 7));
  return d;
}

/** 每日：今天已到点，且今天还没成功跑过。 */
export function dailyDue(now: number, time: string, lastDate: string | undefined): boolean {
  const t = parseTime(time);
  if (!t) return false;
  const due = atTime(now, t);
  if (now < due.getTime()) return false;
  return lastDate !== localDate(new Date(now));
}

/** 每周：最近的应跑时刻（含今天往前到本周配置日）已到点，且该日期还没成功跑过。 */
export function weeklyDue(
  now: number,
  time: string,
  weekday: number,
  lastDate: string | undefined,
): boolean {
  const t = parseTime(time);
  if (!t) return false;
  const due = atTime(now, t, weekday);
  if (now < due.getTime()) return false;
  return lastDate !== localDate(due);
}

function weeklyOccurrenceDate(now: number, time: string, weekday: number): string {
  const t = parseTime(time);
  if (!t) return localDate(new Date(now));
  return localDate(atTime(now, t, weekday));
}

export type SchedulerRunSummary = {
  daily: "ran" | "skipped" | "none";
  weekly: "ran" | "skipped" | "none";
};

export type MemorySchedulerOptions = {
  account?: string;
  log?: JobLog;
  now?: () => number;
  /** 每周复盘短报发送；失败只记日志，不影响任务。 */
  notify?: (text: string) => Promise<void>;
  /** 测试用：覆盖任务执行函数。 */
  runDaily?: typeof runDailyJob;
  runWeekly?: typeof runWeeklyJob;
};

/** 检查一次并执行到点的任务。每日先于每周；同一账号串行由 job.ts 的锁保证。 */
export async function runDueMemoryJobs(
  accountDir: string,
  opts: MemorySchedulerOptions = {},
): Promise<SchedulerRunSummary> {
  const nowFn = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const settings = readWechatSettings(accountDir).settings.memory;
  const summary: SchedulerRunSummary = { daily: "none", weekly: "none" };
  if (!settings.enabled) return summary;

  let store: MemoryStore | undefined;
  try {
    if (!fs.existsSync(memoryDbPath(accountDir))) {
      // 库还不存在：只有真正有日痕迹时 runDailyJob 自己会创建；先读不到日期 → 未跑过。
    } else {
      store = new MemoryStore(memoryDbPath(accountDir), { now: nowFn });
    }
    const lastDaily = store?.getMeta("last_daily_date");
    const lastWeekly = store?.getMeta("last_weekly_date");
    const now = nowFn();
    const dailyIsDue = settings.dailyEnabled && dailyDue(now, settings.dailyTime, lastDaily);
    const weeklyIsDue =
      settings.weeklyEnabled && weeklyDue(now, settings.weeklyTime, settings.weeklyDay, lastWeekly);

    if (dailyIsDue) {
      const daily = await (opts.runDaily ?? runDailyJob)(accountDir, {
        account: opts.account ?? accountDir,
        now,
        log,
      });
      if (!daily) {
        summary.daily = "skipped";
        // 没有待处理回合也算今天跑过：避免每分钟都打开聊天库检查。
        markMeta(accountDir, nowFn, "last_daily_date", localDate(new Date(now)));
      } else {
        summary.daily = "ran";
        const dailyFailed = Boolean(daily.error) || daily.job.status === "failed";
        if (!dailyFailed) {
          markMeta(accountDir, nowFn, "last_daily_date", localDate(new Date(now)));
          // 还有积压：本次已处理到上限，清掉日期标记让下一轮继续续跑。
          try {
            const s2 = new MemoryStore(memoryDbPath(accountDir), { now: nowFn });
            const pending = countPendingTurns(accountDir, s2.processedTurnIds());
            s2.close();
            if (pending && pending > 0) clearMeta(accountDir, nowFn, "last_daily_date");
          } catch {
            /* ignore */
          }
        }
      }
    }

    if (weeklyIsDue) {
      const weekly = await (opts.runWeekly ?? runWeeklyJob)(accountDir, {
        account: opts.account ?? accountDir,
        now: nowFn(),
        log,
      });
      if (!weekly) {
        summary.weekly = "skipped";
        markMeta(
          accountDir,
          nowFn,
          "last_weekly_date",
          weeklyOccurrenceDate(nowFn(), settings.weeklyTime, settings.weeklyDay),
        );
      } else {
        summary.weekly = "ran";
        const weeklyFailed = Boolean(weekly.error) || weekly.job.status === "failed";
        if (!weeklyFailed) {
          markMeta(
            accountDir,
            nowFn,
            "last_weekly_date",
            weeklyOccurrenceDate(nowFn(), settings.weeklyTime, settings.weeklyDay),
          );
        }
        const c = weekly.counts;
        const text =
          `🧠 每周记忆复盘完成：新增 ${c.create} · 更新 ${c.update} · 替代 ${c.supersede ?? 0} · 合并 ${c.merge ?? 0} · 归档 ${c.archive ?? 0} · 提升 ${c.promote ?? 0}` +
          (weekly.error ? `\n注意：${weekly.error}` : "");
        if (opts.notify) {
          try {
            await opts.notify(text);
          } catch (e) {
            log("warn", "memory weekly notify failed:", String(e));
          }
        }
      }
    }
  } catch (e) {
    log("warn", "memory scheduler tick failed:", String(e));
  } finally {
    try {
      store?.close();
    } catch {
      /* ignore */
    }
  }
  return summary;
}

function markMeta(accountDir: string, now: () => number, key: string, value: string): void {
  try {
    const s = new MemoryStore(memoryDbPath(accountDir), { now });
    try {
      s.setMeta(key, value);
    } finally {
      s.close();
    }
  } catch {
    /* ignore */
  }
}

function clearMeta(accountDir: string, now: () => number, key: string): void {
  try {
    const s = new MemoryStore(memoryDbPath(accountDir), { now });
    try {
      s.setMeta(key, "");
    } finally {
      s.close();
    }
  } catch {
    /* ignore */
  }
}

/** 启动调度器（返回停止函数）；立即检查一次以补跑漏掉的任务，之后每 60 秒检查。 */
export function startMemoryScheduler(
  accountDir: string,
  opts: MemorySchedulerOptions = {},
): () => void {
  let stopped = false;
  let running = false;
  let retryAfter = 0;
  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    if (Date.now() < retryAfter) return;
    running = true;
    try {
      await runDueMemoryJobs(accountDir, opts);
      retryAfter = 0;
    } catch (e) {
      opts.log?.("warn", "memory scheduler failed:", String(e));
      retryAfter = Date.now() + RETRY_MS;
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), CHECK_MS);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
