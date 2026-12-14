import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  chatStats,
  getTurn,
  listSessions,
  listTurns,
  openHistoryForRead,
  parseSessionCursor,
  resolveSessionId,
  MAX_PAGE,
} from "./query.js";
import { HistoryStore, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];
const NOW = 1_700_000_000_000;

function open(): { s: HistoryStore; dir: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-query-"));
  dirs.push(d);
  const s = new HistoryStore(historyDbPath(d), NOW);
  stores.push(s);
  return { s, dir: d };
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function session(s: HistoryStore, sid: string, at = NOW): void {
  s.upsertSession({
    sessionId: sid,
    userId: "u1",
    agent: "brain",
    createdAt: at,
    lastUsedAt: at,
  });
}

function turn(s: HistoryStore, sid: string, input: string, answer: string, at = NOW): number {
  const id = s.insertTurn({
    sessionId: sid,
    userId: "u1",
    kind: "brain",
    agent: "brain",
    status: "ok",
    inputText: input,
    startedAt: at,
  });
  s.insertEvents(id, [
    { seq: 1, at: at + 10, type: "thinking", text: "先想想" },
    {
      seq: 2,
      at: at + 20,
      type: "tool",
      toolId: "t1",
      text: "查日志",
      detail: "brain grep",
    },
    { seq: 3, at: at + 30, type: "answer", text: answer },
  ]);
  s.finalizeTurn(id, {
    status: "ok",
    sentText: answer,
    endedAt: at + 40,
    durationMs: 40,
    usageUsed: 100,
    usageSize: 1000,
  });
  return id;
}

describe("listSessions / resolveSessionId", () => {
  it("按最近使用倒序，带回合数，并按短编号反查 sessionId", () => {
    const { s } = open();
    session(s, "s-old", NOW - 1000);
    session(s, "s-new", NOW);
    turn(s, "s-old", "a", "1", NOW - 900);
    turn(s, "s-old", "b", "2", NOW - 800);
    turn(s, "s-new", "c", "3", NOW - 100);

    const { items } = listSessions(s, { userId: "u1" });
    expect(items.map((i) => i.sessionId)).toEqual(["s-new", "s-old"]);
    expect(items[1].turns).toBe(2);
    const short = items[1].shortId;
    expect(resolveSessionId(s, { userId: "u1", shortId: short })).toBe("s-old");
    expect(resolveSessionId(s, { userId: "u1", shortId: 999999 })).toBeUndefined();
  });

  it("limit 夹在 1..MAX_PAGE，cursor 能翻页", () => {
    const { s } = open();
    for (let i = 0; i < 6; i++) session(s, `s${i}`, NOW + i);
    const p1 = listSessions(s, { limit: 3 });
    expect(p1.items).toHaveLength(3);
    expect(p1.nextCursor).toBeDefined();
    const p2 = listSessions(s, { limit: 3, cursor: parseSessionCursor(p1.nextCursor) });
    expect(p2.items[0].sessionId).toBe("s2");
    expect(listSessions(s, { limit: 999 }).items.length).toBeLessThanOrEqual(MAX_PAGE);
  });
});

describe("listTurns / getTurn", () => {
  it("回合倒序 + cursor 翻页；详情带完整事件与用量", () => {
    const { s } = open();
    session(s, "s1");
    const a = turn(s, "s1", "第一轮", "答一", NOW);
    const b = turn(s, "s1", "第二轮", "答二", NOW + 1000);

    const { items } = listTurns(s, { sessionId: "s1", limit: 10 });
    expect(items.map((t) => t.id)).toEqual([b, a]);
    expect(items[0].eventCount).toBe(3);

    const page1 = listTurns(s, { sessionId: "s1", limit: 1 });
    expect(page1.items).toHaveLength(1);
    const page2 = listTurns(s, {
      sessionId: "s1",
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.items[0].id).toBe(a);

    const detail = getTurn(s, a);
    expect(detail?.events.map((e) => e.type)).toEqual(["thinking", "tool", "answer"]);
    expect(detail?.usage).toEqual({ used: 100, size: 1000 });
    expect(detail?.durationMs).toBe(40);
    expect(getTurn(s, 999999)).toBeUndefined();
  });

  it("事件超过上限时截断并标 truncated", () => {
    const { s } = open();
    session(s, "s1");
    const id = s.insertTurn({
      sessionId: "s1",
      userId: "u1",
      kind: "task",
      agent: "worker",
      status: "ok",
      inputText: "x",
      startedAt: NOW,
    });
    s.insertEvents(
      id,
      Array.from({ length: 5 }, (_, i) => ({
        seq: i + 1,
        at: NOW + i,
        type: "tool",
        text: `t${i}`,
      })),
    );
    const detail = getTurn(s, id, { maxEvents: 2 });
    expect(detail?.events).toHaveLength(2);
    expect(detail?.truncated).toBe(true);
    expect(detail?.eventCount).toBe(5);
  });
});

describe("chatStats / openHistoryForRead", () => {
  it("统计会话、回合、事件数与最早/最新时间、按 agent 分布", () => {
    const { s } = open();
    session(s, "s1");
    turn(s, "s1", "a", "1", NOW);
    turn(s, "s1", "b", "2", NOW + 5000);
    const stats = chatStats(s);
    expect(stats.sessions).toBe(1);
    expect(stats.turns).toBe(2);
    expect(stats.events).toBe(6);
    expect(stats.oldestAt).toBe(NOW);
    expect(stats.newestAt).toBe(NOW + 5000);
    expect(stats.byAgent).toEqual([{ agent: "brain", turns: 2 }]);
    expect(stats.byStatus[0].status).toBe("ok");
    expect(stats.dbBytes).toBeGreaterThan(0);
  });

  it("库文件不存在时不建空库，直接返回 undefined", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-query-"));
    dirs.push(d);
    expect(openHistoryForRead(d)).toBeUndefined();
    expect(fs.existsSync(historyDbPath(d))).toBe(false);
  });
});

describe("同毫秒会话翻页", () => {
  it("cursor 带短编号兜底，不会在同一时间戳的会话间跳条或重复", () => {
    const { s } = open();
    for (let i = 0; i < 5; i++) session(s, `same-${i}`, NOW);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const p = listSessions(s, { limit: 2, cursor: parseSessionCursor(cursor) });
      seen.push(...p.items.map((x) => x.sessionId));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });
});
