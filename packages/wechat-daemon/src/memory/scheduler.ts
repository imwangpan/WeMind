/**
 * 记忆后台调度：随 daemon 启动，每 60 秒检查每日/每周是否到点。
 * 触发时间只看本机时区时钟；待处理回合由逐回合台账决定（见 job.ts）。
 * 同一天不重复跑；锁占用/失败不写日期标记，按失败退避重试。
 */

import fs from "node:fs";

import { readWechatSettings } from "../agents/config/wechat-settings.js";
import { countPendingTurns, runDailyJob, runWeeklyJob, type JobLog } from "./job.js";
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

function pendingTurnsNow(accountDir: string, nowFn: () => number): number {
  try {
    let processed = new Set<number>();
    if (fs.existsSync(memoryDbPath(accountDir))) {
      const s = new MemoryStore(memoryDbPath(accountDir), { readOnly: true, now: nowFn });
      try {
        processed = s.processedTurnIds();
      } finally {
        s.close();
      }
    }
    return countPendingTurns(accountDir, processed) ?? 0;
  } catch {
    return 0;
  }
}

export type SchedulerRunSummary = {
  daily: "ran" | "skipped" | "failed" | "none";
  weekly: "ran" | "skipped" | "failed" | "none";
  needsRetry: boolean;
};

export type MemorySchedulerOptions = {
  account?: string;
  log?: JobLog;
  now?: () => number;
  /** 每周复盘短报发送；只有成功完成时才发送，失败只记日志。 */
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
  const summary: SchedulerRunSummary = {
    daily: "none",
    weekly: "none",
    needsRetry: false,
  };
  if (!settings.enabled) return summary;

  try {
    const now = nowFn();
    let lastDaily: string | undefined;
    let lastWeekly: string | undefined;
    if (fs.existsSync(memoryDbPath(accountDir))) {
      const s = new MemoryStore(memoryDbPath(accountDir), { readOnly: true, now: nowFn });
      try {
        lastDaily = s.getMeta("last_daily_date");
        lastWeekly = s.getMeta("last_weekly_date");
      } finally {
        s.close();
      }
    }
    const afterDailyTime = settings.dailyEnabled && dailyDue(now, settings.dailyTime, undefined);
    // 已过每日时间后，即使今天已跑过，只要还有待处理回合也继续补跑（处理批次上限/重启场景）。
    const pending = afterDailyTime ? pendingTurnsNow(accountDir, nowFn) : 0;
    const dailyIsDue =
      afterDailyTime && (dailyDue(now, settings.dailyTime, lastDaily) || pending > 0);

    if (dailyIsDue) {
      let daily: Awaited<ReturnType<typeof runDailyJob>> | undefined;
      try {
        daily = await (opts.runDaily ?? runDailyJob)(accountDir, {
          account: opts.account ?? accountDir,
          now,
          log,
        });
      } catch (e) {
        log("warn", "memory daily job failed:", String(e));
      }
      if (!daily) {
        summary.daily = "failed";
        summary.needsRetry = true;
      } else if (daily.ran === false) {
        if (daily.reason === "no-pending" || daily.reason === "disabled") {
          summary.daily = "skipped";
          markMeta(accountDir, nowFn, "last_daily_date", localDate(new Date(now)));
        } else {
          // locked / error：不能当作今天已经跑过，否则会整天跳过。
          summary.daily = "skipped";
          summary.needsRetry = true;
        }
      } else {
        const dailyFailed = Boolean(daily.error) || daily.job.status === "failed";
        if (dailyFailed) {
          summary.daily = "failed";
          summary.needsRetry = true;
        } else {
          summary.daily = "ran";
          markMeta(accountDir, nowFn, "last_daily_date", localDate(new Date(now)));
          // 还有积压：本次已处理到上限，清掉日期标记让下一轮继续续跑。
          try {
            if (pendingTurnsNow(accountDir, nowFn) > 0) {
              clearMeta(accountDir, nowFn, "last_daily_date");
            }
          } catch {
            /* ignore */
          }
        }
      }
    }

    const weeklyIsDue =
      settings.weeklyEnabled && weeklyDue(now, settings.weeklyTime, settings.weeklyDay, lastWeekly);
    if (weeklyIsDue) {
      const occurrence = weeklyOccurrenceDate(now, settings.weeklyTime, settings.weeklyDay);
      let weekly: Awaited<ReturnType<typeof runWeeklyJob>> | undefined;
      try {
        weekly = await (opts.runWeekly ?? runWeeklyJob)(accountDir, {
          account: opts.account ?? accountDir,
          now: nowFn(),
          log,
        });
      } catch (e) {
        log("warn", "memory weekly job failed:", String(e));
      }
      if (!weekly) {
        summary.weekly = "failed";
        summary.needsRetry = true;
      } else if (weekly.ran === false) {
        if (weekly.reason === "no-pending" || weekly.reason === "disabled") {
          summary.weekly = "skipped";
          markMeta(accountDir, nowFn, "last_weekly_date", occurrence);
        } else {
          summary.weekly = "skipped";
          summary.needsRetry = true;
        }
      } else {
        const weeklyFailed = Boolean(weekly.error) || weekly.job.status === "failed";
        if (weeklyFailed) {
          summary.weekly = "failed";
          summary.needsRetry = true;
        } else {
          summary.weekly = "ran";
          markMeta(accountDir, nowFn, "last_weekly_date", occurrence);
          const c = weekly.counts;
          const text = `🧠 每周记忆复盘完成：新增 ${c.create} · 更新 ${c.update} · 替代 ${c.supersede ?? 0} · 合并 ${c.merge ?? 0} · 归档 ${c.archive ?? 0} · 提升 ${c.promote ?? 0}`;
          if (opts.notify && settings.weeklyNotify) {
            try {
              await opts.notify(text);
            } catch (e) {
              log("warn", "memory weekly notify failed:", String(e));
            }
          }
        }
      }
    }

    if (
      settings.archivedRetentionDays > 0 &&
      (dailyIsDue || weeklyIsDue) &&
      fs.existsSync(memoryDbPath(accountDir))
    ) {
      try {
        const s = new MemoryStore(memoryDbPath(accountDir), { now: nowFn });
        try {
          const removed = s.pruneArchived(settings.archivedRetentionDays * 86_400_000);
          if (removed > 0) log("info", `memory retention removed ${removed} archived memories`);
        } finally {
          s.close();
        }
      } catch (e) {
        log("warn", "memory retention cleanup failed:", String(e));
      }
    }
  } catch (e) {
    summary.needsRetry = true;
    log("warn", "memory scheduler tick failed:", String(e));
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
      const summary = await runDueMemoryJobs(accountDir, opts);
      retryAfter = summary.needsRetry ? Date.now() + RETRY_MS : 0;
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
