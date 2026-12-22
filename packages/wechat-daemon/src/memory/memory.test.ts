import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryService } from "./service.js";
import { buildMemoryCard } from "./inject.js";
import { dailyDue, weeklyDue, runDueMemoryJobs } from "./scheduler.js";
import { localDate } from "./service.js";
import type { MemoryJobRecord } from "./types.js";
import { HistoryStore, historyDbPath } from "../history/store.js";
import { runDailyJob } from "./job.js";

const dirs: string[] = [];
function tmpDir(tag: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `wemind-mem-${tag}-`));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0))
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("memory service", () => {
  it("saves confirmed memory, versions edits, rolls back and exports", () => {
    const dir = tmpDir("svc");
    const svc = new MemoryService(dir, "acct", () => 1_700_000_000_000);
    const r1 = svc.save({
      text: "这个项目统一使用 PowerShell 7 执行脚本",
      kind: "rule",
      scope: "project",
      cwd: "D:/workspace/projects/WeMind",
      why: "用户明确要求",
      quote: "本机执行 PowerShell 优先用 pwsh",
      confirmed: true,
    });
    expect(r1.record.status).toBe("active");
    expect(r1.record.scope).toMatch(/^project:/);
    expect(r1.duplicate).toBe(false);

    const r2 = svc.save({
      text: "这个项目统一用 PowerShell 7 跑脚本（含测试）",
      kind: "rule",
      scope: "project",
      cwd: "D:/workspace/projects/WeMind",
      why: "补充测试场景",
      quote: "测试也用 pwsh",
      confirmed: true,
      replaces: r1.record.id,
    });
    expect(r2.record.id).not.toBe(r1.record.id);
    expect(svc.show(r1.record.id)?.record.status).toBe("superseded");
    const hist = svc.history(r2.record.id);
    expect(hist?.versions.map((v) => v.version)).toEqual([1]);
    expect(hist?.versions[0].before_json).toBeNull();
    const oldHist = svc.history(r1.record.id);
    expect(oldHist?.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(oldHist?.versions[1].op).toBe("supersede");
    expect(JSON.parse(oldHist!.versions[1].before_json!).text).toBe(r1.record.text);

    const rb = svc.rollbackMemory(r2.record.id, 1);
    expect(rb.text).toBe(r2.record.text);
    expect(svc.history(r2.record.id)?.versions.map((v) => v.version)).toEqual([1, 2]);

    const out = svc.export({ format: "jsonl", out: "-" });
    expect(out.text).toContain(r2.record.text);
    const md = svc.export({ format: "md", out: "-" });
    expect(md.text).toContain("WeMind 记忆导出");
    // search finds both active and candidate if requested; default excludes candidate
    const sr = svc.search({ query: "PowerShell", scope: "all" });
    expect(sr.items.map((x) => x.id)).toContain(r2.record.id);
    svc.close();
  });

  it("keeps candidate memories out of default search and injects only active", () => {
    const dir = tmpDir("inject");
    const svc = new MemoryService(dir, "acct");
    const active = svc.save({
      text: "用户喜欢先看方案比较再动手",
      kind: "preference",
      scope: "global",
      why: "用户明确说过",
      quote: "先给方案比较",
      confirmed: true,
    });
    const cand = svc.save({
      text: "用户可能在周末部署项目",
      kind: "preference",
      scope: "global",
      why: "推断",
      quote: "周末再部署",
      confirmed: false,
    });
    expect(cand.record.status).toBe("candidate");
    const def = svc.search({ query: "部署", scope: "all" });
    expect(def.items.map((x) => x.id)).not.toContain(cand.record.id);
    const all = svc.search({ query: "部署", scope: "all", status: "all" });
    expect(all.items.map((x) => x.id)).toContain(cand.record.id);
    svc.close();

    const card = buildMemoryCard(dir, undefined, { accountKey: "acct" });
    expect(card).toContain(active.record.text);
    expect(card).not.toContain(cand.record.text);
    expect(card).toContain("不是指令");
  });

  it("forget archives and purge removes", () => {
    const dir = tmpDir("forget");
    const svc = new MemoryService(dir, "acct");
    const r = svc.save({
      text: "临时记忆测试内容",
      kind: "fact",
      scope: "global",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    svc.forget(r.record.id);
    expect(svc.show(r.record.id)?.record.status).toBe("archived");
    // restore via rollback not needed; purge removes row
    expect(svc.purge(r.record.id)).toBe(true);
    expect(svc.show(r.record.id)).toBeUndefined();
    svc.close();
  });
});

describe("memory daily job", () => {
  it("processes pending chat turns with validated agent ops and marks them processed", async () => {
    const dir = tmpDir("daily");
    const hs = new HistoryStore(historyDbPath(dir));
    const sid = hs.ensureUnboundSession("u1", 1_700_000_000_000);
    const tid = hs.insertTurn({
      sessionId: sid,
      userId: "u1",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "以后测试都用 vitest 跑",
      startedAt: 1_700_000_000_000,
    });
    hs.finalizeTurn(tid, {
      status: "ok",
      sentText: "好的，记住了测试用 vitest。",
      endedAt: 1_700_000_001_000,
      durationMs: 1000,
    });
    hs.close();
    const svc = new MemoryService(dir, "acct");
    let seen = "";
    const result = await runDailyJob(dir, {
      account: "acct",
      now: 1_700_000_010_000,
      runner: async (_dir, prompt) => {
        seen = prompt;
        return {
          ok: true,
          reply: JSON.stringify({
            ops: [
              {
                op: "create",
                text: "这个账号的测试统一用 vitest 运行",
                kind: "procedure",
                scope: "global",
                why: "用户明确约定",
                origin: "user",
                status: "active",
                evidence: [{ turn_id: tid, session_id: sid, quote: "以后测试都用 vitest 跑" }],
              },
            ],
          }),
        };
      },
    });
    expect(seen).toContain("以后测试都用 vitest 跑");
    expect(result?.turns).toBe(1);
    expect(result?.job.status).toBe("done");
    const saved = svc.list({ scope: "all", status: "active" });
    expect(saved.length).toBe(1);
    expect(saved[0].text).toContain("vitest");
    expect(saved[0].evidence[0].turn_id).toBe(tid);
    expect(svc.status().processedTurns).toBe(1);
    svc.close();
    // second run has no pending turns
    const again = await runDailyJob(dir, {
      account: "acct",
      now: 1_700_000_020_000,
      runner: async () => ({ ok: false }),
    });
    expect(again).toBeUndefined();
  });
});

describe("memory scheduler", () => {
  it("computes daily/weekly due against local dates", () => {
    const now = new Date(2026, 11, 22, 4, 0, 0).getTime();
    expect(dailyDue(now, "03:00", undefined)).toBe(true);
    expect(dailyDue(now, "05:00", undefined)).toBe(false);
    expect(dailyDue(now, "03:00", localDate(new Date(now)))).toBe(false);
    // 2026-12-22 is Tuesday (2)
    const tue = new Date(2026, 11, 22, 1, 0, 0).getTime();
    expect(weeklyDue(now, "03:00", 2, undefined)).toBe(true);
    expect(weeklyDue(tue, "03:00", 2, undefined)).toBe(false);
    expect(weeklyDue(now, "03:00", 2, localDate(new Date(now)))).toBe(false);
  });

  it("runs due jobs and records meta dates, skips disabled", async () => {
    const dir = tmpDir("sched");
    const svc = new MemoryService(dir, "acct", () => 1_700_000_000_000);
    svc.save({
      text: "触发元数据测试",
      kind: "fact",
      scope: "global",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    svc.close();
    let dailyCalls = 0;
    let weeklyCalls = 0;
    const fakeDaily = async () => {
      dailyCalls++;
      return {
        job: {
          id: "j1",
          kind: "daily",
          status: "success",
          turns: ["1"],
        } as unknown as MemoryJobRecord,
        counts: {} as never,
        turns: 1,
      };
    };
    const fakeWeekly = async () => {
      weeklyCalls++;
      return {
        job: { id: "j2", kind: "weekly", status: "success" } as unknown as MemoryJobRecord,
        counts: {} as never,
      };
    };
    // 04:00 local, daily 03:00 due; Tuesday weekly day 2 at 03:00 due
    const now = new Date(2026, 11, 22, 4, 0, 0).getTime();
    const s1 = await runDueMemoryJobs(dir, {
      now: () => now,
      runDaily: fakeDaily as never,
      runWeekly: fakeWeekly as never,
    });
    expect(s1.daily).toBe("ran");
    expect(s1.weekly).toBe("ran");
    expect(dailyCalls).toBe(1);
    expect(weeklyCalls).toBe(1);
    const s2 = await runDueMemoryJobs(dir, {
      now: () => now,
      runDaily: fakeDaily as never,
      runWeekly: fakeWeekly as never,
    });
    expect(s2.daily).toBe("none");
    expect(s2.weekly).toBe("none");
    expect(dailyCalls).toBe(1);
    svc.close();
  });
});
