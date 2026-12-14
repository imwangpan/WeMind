import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { desegment, searchTurns } from "./search.js";
import { segmentText } from "./segment.js";
import { HistoryStore, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];

const NOW = 1_700_000_000_000;

function open(): HistoryStore {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-search-"));
  dirs.push(d);
  const s = new HistoryStore(historyDbPath(d), NOW);
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** 造一轮带检索行的记录：`withFts=false` 用来验证 LIKE 兜底路径。 */
function addTurn(
  s: HistoryStore,
  sid: string,
  input: string,
  answer: string,
  startedAt: number,
  opts: { withFts?: boolean } = {},
): number {
  const id = s.insertTurn({
    sessionId: sid,
    userId: "u1",
    kind: "brain",
    agent: "brain",
    status: "ok",
    inputText: input,
    startedAt,
  });
  s.finalizeTurn(id, {
    status: "ok",
    sentText: answer,
    endedAt: startedAt + 1000,
  });
  if (opts.withFts !== false) s.insertSearchRow(id, sid, segmentText(`${input}\n${answer}`));
  return id;
}

describe("searchTurns", () => {
  it("双字词用短语精确命中，且不命中顺序颠倒的句子", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    const good = addTurn(s, sid, "今天报错了", "看看", NOW - 1000);
    addTurn(s, sid, "错了今天报", "看看", NOW - 2000);
    const r = searchTurns(s, { query: "报错", now: NOW });
    expect(r.mode).toBe("phrase");
    expect(r.hits.map((h) => h.turnId)).toEqual([good]);
    expect(r.hits[0]!.snippet).toContain("报错");
  });

  it("片段里的按字切分空格被收回，展示为正常中文", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    addTurn(s, sid, "帮我看看今天的日志报错", "好", NOW - 1000);
    const hit = searchTurns(s, { query: "报错", now: NOW }).hits[0]!;
    expect(hit.snippet).toContain("[报错]");
    expect(hit.snippet).not.toContain("日 志");
  });

  it("多个关键词用 AND，都命中才返回", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    const both = addTurn(s, sid, "报错 日志", "好", NOW - 1000);
    addTurn(s, sid, "报错 图片", "好", NOW - 2000);
    expect(searchTurns(s, { query: "报错 日志", now: NOW }).hits.map((h) => h.turnId)).toEqual([
      both,
    ]);
  });

  it("短语零命中后自动降级到 NEAR，命中中间多打字的句子", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    const fuzzy = addTurn(s, sid, "报了个错，请看看", "好", NOW - 1000);
    const r = searchTurns(s, { query: "报错", now: NOW });
    expect(r.mode).toBe("near");
    expect(r.hits.map((h) => h.turnId)).toEqual([fuzzy]);
  });

  it("用户勾模糊时直接用 NEAR，不先跑短语", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    addTurn(s, sid, "报错", "好", NOW - 1000);
    expect(searchTurns(s, { query: "报错", fuzzy: true, now: NOW }).mode).toBe("near");
  });

  it("索引缺失时用 LIKE 兜底，并如实报告降级原因", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    const id = addTurn(s, sid, "今天报错了", "看看", NOW - 1000, {
      withFts: false,
    });
    const r = searchTurns(s, { query: "报错", now: NOW });
    expect(r.mode).toBe("like");
    expect(r.degraded).toBe("like");
    expect(r.hits.map((h) => h.turnId)).toEqual([id]);
  });

  it("LIKE 兜底在长窗口时会收窄到 7 天并说明", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    addTurn(s, sid, "今天报错了", "看看", NOW - 30 * 86_400_000, {
      withFts: false,
    });
    const r = searchTurns(s, { query: "报错", now: NOW });
    expect(r.degraded).toBe("like");
    expect(r.scannedDays).toBe(7);
    expect(r.hits).toHaveLength(0);
    expect(r.note).toContain("7 天");
  });

  it("按用户、会话、天数过滤，结果按时间倒序", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    const recent = addTurn(s, sid, "报错一", "好", NOW - 1000);
    addTurn(s, sid, "报错二", "好", NOW - 20 * 86_400_000);
    expect(searchTurns(s, { query: "报错", now: NOW, days: 7 }).hits.map((h) => h.turnId)).toEqual([
      recent,
    ]);
    expect(searchTurns(s, { query: "报错", now: NOW, userId: "u2" }).hits).toHaveLength(0);
    expect(searchTurns(s, { query: "报错", now: NOW, sessionId: "s-other" }).hits).toHaveLength(0);
  });

  it("空关键词与纯标点输入直接返回空，不抛错", () => {
    const s = open();
    expect(searchTurns(s, { query: "   " })).toMatchObject({
      mode: "none",
      hits: [],
    });
    expect(searchTurns(s, { query: "！？", now: NOW }).hits).toEqual(expect.any(Array));
  });

  it("limit 被夹在 1..200", () => {
    const s = open();
    const sid = s.ensureUnboundSession("u1", 1);
    for (let i = 0; i < 3; i++) addTurn(s, sid, `报错 ${i}`, "好", NOW - i * 1000);
    expect(searchTurns(s, { query: "报错", now: NOW, limit: 0 }).hits).toHaveLength(1);
    expect(searchTurns(s, { query: "报错", now: NOW, limit: 999 }).hits).toHaveLength(3);
  });
});

describe("desegment", () => {
  it("只收掉汉字之间的空格，中英之间保留一个", () => {
    expect(desegment("今 天 报 错 orange 了")).toBe("今天报错 orange 了");
  });
});
