import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryService } from "./service.js";
import { MemoryStore, memoryDbPath } from "./store.js";
import { buildMemoryCard } from "./inject.js";
import { dailyDue, weeklyDue, runDueMemoryJobs } from "./scheduler.js";
import { localDate } from "./service.js";
import type { MemoryJobRecord } from "./types.js";
import { HistoryStore, historyDbPath } from "../history/store.js";
import { runDailyJob } from "./job.js";
import { prepareOps } from "./ops.js";
import { chooseMemoryAgent } from "./agent.js";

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

describe("memory background agent selection", () => {
  it("memory.agent 不可用时告警并回退默认后台 Agent", () => {
    const broken = { name: "broken-agent" } as never;
    const fallback = { name: "default-worker" } as never;
    const picked = chooseMemoryAgent(
      "broken-agent",
      {} as never,
      tmpDir("agent"),
      () => broken,
      () => fallback,
      () => "未知 agent",
    );
    expect(picked.agent).toBe(fallback);
    expect(picked.warning).toContain("memory.agent=broken-agent");
    expect(picked.warning).toContain("未知 agent");
  });

  it("memory.agent 可用时直接使用，不触碰默认回退", () => {
    const preferred = { name: "custom-agent" } as never;
    let fallbackCalls = 0;
    const picked = chooseMemoryAgent(
      "custom-agent",
      {} as never,
      tmpDir("agent"),
      () => preferred,
      () => {
        fallbackCalls += 1;
        return { name: "default-worker" } as never;
      },
      () => null,
    );
    expect(picked.agent).toBe(preferred);
    expect(picked.warning).toBeUndefined();
    expect(fallbackCalls).toBe(0);
  });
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

  it("save derives evidence session and source time from turn_id", () => {
    const dir = tmpDir("save-turn");
    const hs = new HistoryStore(historyDbPath(dir));
    const sid = hs.ensureUnboundSession("u1", 1_700_000_000_000);
    const tid = hs.insertTurn({
      sessionId: sid,
      userId: "u1",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "以后安装依赖都用 pnpm",
      startedAt: 1_700_000_000_000,
    });
    hs.finalizeTurn(tid, {
      status: "ok",
      sentText: "好的。",
      endedAt: 1_700_000_001_000,
      durationMs: 1000,
    });
    hs.close();

    const svc = new MemoryService(dir, "acct", () => 1_700_000_010_000);
    const r = svc.save({
      text: "安装依赖统一使用 pnpm",
      kind: "procedure",
      scope: "global",
      why: "用户明确要求",
      quote: "以后安装依赖都用 pnpm",
      confirmed: true,
      sessionId: "wrong-session-id",
      turnId: tid,
    });
    expect(r.record.evidence[0].session_id).toBe(sid);
    expect(r.record.evidence[0].turn_id).toBe(tid);
    expect(r.record.evidence[0].source_at).toBe(1_700_000_000_000);
    expect(r.record.evidence[0].verified).toBe(1);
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

  it("save defaults to current project scope (global only without cwd)", () => {
    const dir = tmpDir("scope-default");
    const svc = new MemoryService(dir, "acct");
    const inProject = svc.save({
      text: "这个项目保存记忆默认归到当前项目",
      kind: "rule",
      cwd: "D:/workspace/projects/WeMind",
      why: "用户明确说按推荐执行",
      quote: "默认当前项目",
      confirmed: true,
    });
    expect(inProject.record.scope).toMatch(/^project:/);
    const noCwd = svc.save({
      text: "没有项目目录时保存的记忆落到全局",
      kind: "fact",
      why: "用户明确说按推荐执行",
      quote: "没有项目才全局",
      confirmed: true,
    });
    expect(noCwd.record.scope).toBe("global");
    svc.close();
  });

  it("export defaults to active+candidate and history includes archived", () => {
    const dir = tmpDir("export-default");
    const svc = new MemoryService(dir, "acct");
    const active = svc.save({
      text: "导出默认包含的生效记忆",
      kind: "fact",
      scope: "global",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    const archived = svc.save({
      text: "导出默认不应包含的归档记忆",
      kind: "fact",
      scope: "global",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    svc.forget(archived.record.id);
    const out = svc.export({ format: "json", out: "-" });
    const parsed = JSON.parse(out.text) as { memories: Array<{ id: string }> };
    expect(parsed.memories.map((m) => m.id)).toContain(active.record.id);
    expect(parsed.memories.map((m) => m.id)).not.toContain(archived.record.id);
    const withHistory = svc.export({ format: "json", out: "-", history: true });
    expect(withHistory.text).toContain(archived.record.id);
    svc.close();
  });

  it("superseding with identical text does not self-reference", () => {
    const dir = tmpDir("same-text");
    const svc = new MemoryService(dir, "acct");
    const r1 = svc.save({
      text: "同文本替代测试：使用 pnpm 安装依赖",
      kind: "rule",
      scope: "global",
      why: "初版",
      quote: "原话",
      confirmed: true,
    });
    const r2 = svc.save({
      text: "同文本替代测试：使用 pnpm 安装依赖",
      kind: "rule",
      scope: "global",
      why: "再确认一次",
      quote: "原话",
      confirmed: true,
      replaces: r1.record.id,
    });
    expect(r2.record.status).toBe("active");
    expect(r2.record.superseded_by ?? null).toBeNull();
    expect(svc.show(r1.record.id)?.record.status).toBe("active");
    svc.close();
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
    expect(result.ran).toBe(true);
    if (!result.ran) throw new Error("expected daily job to run");
    expect(result.turns).toBe(1);
    expect(result.job.status).toBe("done");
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
    expect(again.ran).toBe(false);
    if (!again.ran) expect(again.reason).toBe("no-pending");
  });

  it("derives evidence session_id from turn_id when the model omits or mis-fills it", async () => {
    const dir = tmpDir("daily-session-derive");
    const hs = new HistoryStore(historyDbPath(dir));
    const sid1 = hs.ensureUnboundSession("u1", 1_700_000_000_000);
    const tid1 = hs.insertTurn({
      sessionId: sid1,
      userId: "u1",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "以后安装依赖都用 pnpm",
      startedAt: 1_700_000_000_000,
    });
    hs.finalizeTurn(tid1, {
      status: "ok",
      sentText: "好的。",
      endedAt: 1_700_000_001_000,
      durationMs: 1000,
    });
    const sid2 = hs.ensureUnboundSession("u2", 1_700_000_002_000);
    const tid2 = hs.insertTurn({
      sessionId: sid2,
      userId: "u2",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "提交信息不要包含共同创作者",
      startedAt: 1_700_000_002_000,
    });
    hs.finalizeTurn(tid2, {
      status: "ok",
      sentText: "记住了。",
      endedAt: 1_700_000_003_000,
      durationMs: 1000,
    });
    hs.close();

    const svc = new MemoryService(dir, "acct");
    const result = await runDailyJob(dir, {
      account: "acct",
      now: 1_700_000_010_000,
      runner: async () => ({
        ok: true,
        reply: JSON.stringify({
          ops: [
            {
              op: "create",
              text: "安装依赖统一使用 pnpm",
              kind: "procedure",
              scope: "global",
              why: "用户明确约定",
              origin: "user",
              status: "active",
              evidence: [
                { turn_id: tid1, session_id: "wrong-session-id", quote: "以后安装依赖都用 pnpm" },
              ],
            },
            {
              op: "create",
              text: "提交信息不要包含共同创作者",
              kind: "rule",
              scope: "global",
              why: "用户明确要求",
              origin: "user",
              status: "active",
              evidence: [{ turn_id: tid2, quote: "提交信息不要包含共同创作者" }],
            },
          ],
        }),
      }),
    });
    expect(result.ran).toBe(true);
    if (!result.ran) throw new Error("expected daily job to run");
    expect(result.job.status).toBe("done");
    const saved = svc.list({ scope: "all", status: "active" });
    expect(saved.length).toBe(2);
    const byText = new Map(saved.map((m) => [m.text, m]));
    expect(byText.get("安装依赖统一使用 pnpm")?.evidence[0].session_id).toBe(sid1);
    expect(byText.get("提交信息不要包含共同创作者")?.evidence[0].session_id).toBe(sid2);
    expect(svc.status().processedTurns).toBe(2);
    svc.close();
  });

  it("rejects non-number/non-numeric-string turn_id values", () => {
    const dir = tmpDir("turn-id-type");
    const store = new MemoryStore(memoryDbPath(dir));
    const ctx = {
      mode: "daily" as const,
      jobId: "job_test",
      actor: "test",
      turns: new Map([
        [
          1,
          {
            turnId: 1,
            sessionId: "s1",
            agent: "brain",
            inputText: "原话",
            sentText: "",
            eventsText: "",
            startedAt: 1,
          },
        ],
      ]),
      allowedScopes: new Set(["global"]),
      allowedOps: new Set(["create"]),
    };
    const makeOp = (turnId: unknown) => [
      {
        op: "create",
        text: "测试记忆内容",
        kind: "fact",
        scope: "global",
        why: "测试",
        origin: "user",
        evidence: [{ turn_id: turnId, quote: "原话" }],
      },
    ];
    for (const bad of [true, [1], "1x", null, {}]) {
      expect(() => prepareOps(store, makeOp(bad), ctx)).toThrow(/turn_id 不合法/);
    }
    expect(prepareOps(store, makeOp("1"), ctx)).toHaveLength(1);
    store.close();
  });

  it("rejects user-origin evidence not from input and skips a poison batch after 3 failures", async () => {
    const dir = tmpDir("daily-poison");
    const hs = new HistoryStore(historyDbPath(dir));
    const sid = hs.ensureUnboundSession("u1", 1_700_000_000_000);
    const tid = hs.insertTurn({
      sessionId: sid,
      userId: "u1",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "用户说以后用 pnpm 安装依赖",
      startedAt: 1_700_000_000_000,
    });
    hs.finalizeTurn(tid, {
      status: "ok",
      sentText: "收到。",
      endedAt: 1_700_000_001_000,
      durationMs: 1000,
    });
    hs.close();
    const svc = new MemoryService(dir, "acct");
    const runner = async () => ({
      ok: true,
      reply: JSON.stringify({
        ops: [
          {
            op: "create",
            text: "以后用 pnpm 安装依赖",
            kind: "procedure",
            scope: "global",
            why: "用户说了",
            origin: "user",
            status: "active",
            evidence: [{ turn_id: tid, session_id: sid, quote: "完全不在原文里的引文" }],
          },
        ],
      }),
    });
    for (let i = 0; i < 2; i++) {
      const r = await runDailyJob(dir, { account: "acct", now: 1_700_000_010_000 + i, runner });
      expect(r.ran).toBe(true);
      if (!r.ran) throw new Error("expected run");
      expect(r.error).toBeTruthy();
      expect(r.job.status).toBe("failed");
      expect(svc.status().processedTurns).toBe(0);
    }
    const third = await runDailyJob(dir, { account: "acct", now: 1_700_000_010_002, runner });
    expect(third.ran).toBe(true);
    if (!third.ran) throw new Error("expected run");
    expect(third.job.status).toBe("skipped");
    expect(svc.status().processedTurns).toBe(1);
    const after = await runDailyJob(dir, { account: "acct", now: 1_700_000_010_003, runner });
    expect(after.ran).toBe(false);
    if (!after.ran) expect(after.reason).toBe("no-pending");
    svc.close();
  });

  it("daily ops cannot update a memory from another project scope", async () => {
    const dir = tmpDir("daily-cross-scope");
    const svc = new MemoryService(dir, "acct");
    const other = svc.save({
      text: "另一个项目的记忆不允许被每日批次修改",
      kind: "fact",
      scope: "project:other-project",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    const hs = new HistoryStore(historyDbPath(dir));
    const sid = hs.ensureUnboundSession("u1", 1_700_000_000_000);
    const tid = hs.insertTurn({
      sessionId: sid,
      userId: "u1",
      kind: "brain",
      origin: "wechat",
      agent: "brain",
      status: "ok",
      inputText: "当前项目没有 cwd",
      startedAt: 1_700_000_000_000,
    });
    hs.finalizeTurn(tid, {
      status: "ok",
      sentText: "好",
      endedAt: 1_700_000_001_000,
      durationMs: 1000,
    });
    hs.close();
    const r = await runDailyJob(dir, {
      account: "acct",
      now: 1_700_000_010_000,
      runner: async () => ({
        ok: true,
        reply: JSON.stringify({
          ops: [
            {
              op: "update",
              id: other.record.id,
              text: "被越权修改后的内容",
              why: "越权",
            },
          ],
        }),
      }),
    });
    expect(r.ran).toBe(true);
    if (!r.ran) throw new Error("expected run");
    expect(r.error).toBeTruthy();
    const latest = svc.history(other.record.id)?.record;
    expect(latest?.text).toBe(other.record.text);
    svc.close();
  });
});

describe("memory retention", () => {
  it("prunes only archived memories older than archivedRetentionDays", () => {
    const dir = tmpDir("retention");
    let now = 1_700_000_000_000;
    const svc = new MemoryService(dir, "acct", () => now);
    const old = svc.save({
      text: "过期后应被清理的归档记忆",
      kind: "fact",
      scope: "global",
      why: "测试",
      quote: "原话",
      confirmed: true,
    });
    svc.forget(old.record.id);
    try {
      const s = new MemoryStore(memoryDbPath(dir), { now: () => now });
      try {
        expect(s.getMemory(old.record.id)?.status).toBe("archived");
        expect(s.pruneArchived(30 * 86_400_000)).toBe(0);
      } finally {
        s.close();
      }
      now += 31 * 86_400_000;
      const s2 = new MemoryStore(memoryDbPath(dir), { now: () => now });
      try {
        expect(s2.pruneArchived(30 * 86_400_000)).toBe(1);
        expect(s2.getMemory(old.record.id)).toBeUndefined();
      } finally {
        s2.close();
      }
    } finally {
      svc.close();
    }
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

  it("respects weeklyNotify=false while still running the weekly job", async () => {
    const dir = tmpDir("sched-notify");
    fs.writeFileSync(
      path.join(dir, "wechat-settings.json"),
      JSON.stringify({
        version: 1,
        memory: { dailyEnabled: false, weeklyDay: 2, weeklyTime: "03:00", weeklyNotify: false },
      }),
    );
    let weeklyCalls = 0;
    let notifications = 0;
    const fakeWeekly = async () => {
      weeklyCalls++;
      return {
        job: { id: "j1", kind: "weekly", status: "success" } as unknown as MemoryJobRecord,
        counts: { create: 0, update: 0, supersede: 0, merge: 0, archive: 0, promote: 0 } as never,
      };
    };
    const now = new Date(2026, 11, 22, 4, 0, 0).getTime();
    const r = await runDueMemoryJobs(dir, {
      now: () => now,
      runWeekly: fakeWeekly as never,
      notify: async () => {
        notifications++;
      },
    });
    expect(r.weekly).toBe("ran");
    expect(weeklyCalls).toBe(1);
    expect(notifications).toBe(0);
  });

  it("does not mark a locked/error job as done and retries next tick", async () => {
    const dir = tmpDir("sched-locked");
    const now = new Date(2026, 11, 22, 4, 0, 0).getTime();
    let dailyCalls = 0;
    let weeklyCalls = 0;
    let notifications = 0;
    const lockedDaily = async () => {
      dailyCalls++;
      return { ran: false as const, reason: "locked" as const };
    };
    const lockedWeekly = async () => {
      weeklyCalls++;
      return { ran: false as const, reason: "locked" as const };
    };
    const s1 = await runDueMemoryJobs(dir, {
      now: () => now,
      runDaily: lockedDaily as never,
      runWeekly: lockedWeekly as never,
      notify: async () => {
        notifications++;
      },
    });
    expect(s1.daily).toBe("skipped");
    expect(s1.weekly).toBe("skipped");
    expect(s1.needsRetry).toBe(true);
    expect(notifications).toBe(0);
    const s2 = await runDueMemoryJobs(dir, {
      now: () => now,
      runDaily: lockedDaily as never,
      runWeekly: lockedWeekly as never,
      notify: async () => {
        notifications++;
      },
    });
    expect(dailyCalls).toBe(2);
    expect(weeklyCalls).toBe(2);
    expect(s2.needsRetry).toBe(true);
    expect(notifications).toBe(0);
  });
});
