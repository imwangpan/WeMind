import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { searchTurns } from "./search.js";
import { segmentText } from "./segment.js";
import { historyDbPath, HistoryStore } from "./store.js";
import { HistoryWriter } from "./writer.js";

const dirs: string[] = [];
const writers: HistoryWriter[] = [];
const NOW = 1_700_000_000_000;

function open(opts: Partial<ConstructorParameters<typeof HistoryWriter>[0]> = {}): {
  w: HistoryWriter;
  dir: string;
  db: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-writer-"));
  dirs.push(dir);
  const db = opts.dbPath ?? historyDbPath(dir);
  const w = new HistoryWriter({
    dbPath: db,
    flushMs: 10_000,
    pruneIntervalMs: 0,
    now: () => NOW,
    ...opts,
  });
  writers.push(w);
  return { w, dir, db };
}

afterEach(() => {
  for (const w of writers.splice(0)) w.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function turnRow(sessionId: string) {
  return {
    sessionId,
    userId: "u1",
    kind: "brain" as const,
    agent: "brain",
    status: "running" as const,
    inputText: "今天报错了吗",
    startedAt: NOW,
  };
}

describe("HistoryWriter", () => {
  it("回合先生成记录，健康状态能读到条数", () => {
    const { w } = open();
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn(turnRow(sid))!;
    expect(id).toBeGreaterThan(0);
    expect(w.health()).toMatchObject({ enabled: true, turns: 1 });
  });

  it("事件先进缓冲，收尾时先刷缓冲再补输出", () => {
    const { w, db } = open({ batchMax: 1000 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn(turnRow(sid))!;
    w.pushEvents(id, [{ seq: 1, at: NOW + 1, type: "answer", text: "缓冲里" }]);
    // 还没到批量阈值，也没到时间：此刻库里应当看不到这条事件。
    expect(store.query("SELECT * FROM chat_events WHERE turn_id = ?", id)).toHaveLength(0);
    w.finalize(
      id,
      {
        status: "ok",
        sentText: "报了三次",
        endedAt: NOW + 10,
        sessionId: sid,
        durationMs: 10,
      },
      segmentText("今天报错了吗\n报了三次"),
    );
    const events = store.query("SELECT * FROM chat_events WHERE turn_id = ?", id);
    expect(events).toHaveLength(1);
    expect(
      store.query<{ status: string }>("SELECT status FROM chat_turns WHERE id = ?", id)[0]!.status,
    ).toBe("ok");
    // 收尾顺带写了检索行，立刻能搜到。
    expect(searchTurns(store, { query: "报错", now: NOW }).hits.map((h) => h.turnId)).toContain(id);
    expect(fs.existsSync(db)).toBe(true);
  });

  it("批量阈值到了立即落库，不用等定时器", () => {
    const { w } = open({ batchMax: 2 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn(turnRow(sid))!;
    w.pushEvents(id, [{ seq: 1, at: NOW, type: "thinking", text: "a" }]);
    w.pushEvents(id, [{ seq: 2, at: NOW + 1, type: "thinking", text: "b" }]);
    expect(store.query("SELECT * FROM chat_events WHERE turn_id = ?", id)).toHaveLength(2);
  });

  it("sweep 把上次没走完的回合标成中断", () => {
    const { w } = open();
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn(turnRow(sid))!;
    expect(w.sweep(NOW + 5)).toBe(1);
    const row = store.query<{ status: string; error: string }>(
      "SELECT status, error FROM chat_turns WHERE id = ?",
      id,
    )[0]!;
    expect(row.status).toBe("interrupted");
    expect(row.error).toContain("重启");
  });

  it("按体积清理有节流，force 可以跳过", () => {
    const { w } = open({ pruneIntervalMs: 3600_000 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    for (let i = 0; i < 3; i++) {
      const id = w.beginTurn({
        ...turnRow(sid),
        startedAt: NOW - (10 - i) * 86_400_000,
      })!;
      w.finalize(id, { status: "ok", sessionId: sid, endedAt: NOW });
    }
    expect(w.maybePrune({ days: 3 }, { force: true })).toContain("清理");
    // 刚跑完，第二次在节流窗口内，直接跳过且不报错。
    expect(w.maybePrune({ days: 3 })).toBeUndefined();
  });

  it("daemon 启动时的强制清理不受节流限制", () => {
    const { w } = open({ pruneIntervalMs: 3600_000 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn({ ...turnRow(sid), startedAt: NOW - 30 * 86_400_000 })!;
    w.finalize(id, { status: "ok", sessionId: sid, endedAt: NOW - 30 * 86_400_000 });
    // 启动时 force：即使节流窗口内也要真的删掉 30 天前那一轮。
    const said = w.maybePrune({ days: 7 }, { force: true });
    expect(said).toContain("清理");
    expect(store.query("SELECT * FROM chat_turns")).toHaveLength(0);
  });

  it("库打不开时只降级，不影响调用方", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-broken-"));
    dirs.push(dir);
    // 拿一个目录顶替 db 文件：SQLite 打不开，writer 必须自认倒霉而不是抛错。
    const bad = path.join(dir, "chat-history.db");
    fs.mkdirSync(bad);
    const w = new HistoryWriter({ dbPath: bad, now: () => NOW });
    writers.push(w);
    const h = w.health();
    expect(h.enabled).toBe(false);
    expect(h.problem).toBeTruthy();
    expect(w.beginTurn(turnRow("unbound:u1"))).toBeUndefined();
    expect(w.storeOrUndefined()).toBeUndefined();
  });
});

describe("评审修复回归", () => {
  it("close（进程退出）先刷完缓冲再关库", () => {
    const { w, db } = open({ batchMax: 1000 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn(turnRow(sid))!;
    w.pushEvents(id, [{ seq: 0, at: NOW, type: "answer", text: "退出前" }]);
    w.close();
    const s = new HistoryStore(db, NOW);
    expect(s.query("SELECT * FROM chat_events WHERE turn_id = ?", id)).toHaveLength(1);
    s.close();
  });

  it("关闭记录后不再清理已有数据", () => {
    const { w } = open();
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn({ ...turnRow(sid), startedAt: NOW - 100 * 86_400_000 })!;
    w.finalize(id, { status: "ok", sessionId: sid, endedAt: NOW - 100 * 86_400_000 });
    expect(w.maybePrune({ enabled: false, days: 3 }, { force: true })).toBeUndefined();
    expect(store.query("SELECT * FROM chat_turns")).toHaveLength(1);
  });

  it("进行中的回合跳过清理，收尾时还能正常写", () => {
    const { w } = open({ pruneIntervalMs: 0, batchMax: 1 });
    const store = w.storeOrUndefined()!;
    const sid = store.ensureUnboundSession("u1", NOW);
    const id = w.beginTurn({ ...turnRow(sid), startedAt: NOW - 100 * 86_400_000 })!;
    // 上限 1 字节逼它删到空；running 行必须留下来。
    w.maybePrune({ enabled: true, days: 0, maxBytes: 1 }, { force: true });
    expect(store.query("SELECT status FROM chat_turns WHERE id = ?", id)[0]).toMatchObject({
      status: "running",
    });
    w.finalize(id, { status: "ok", sessionId: sid, endedAt: NOW, sentText: "答完了" });
    w.pushEvents(id, [{ seq: 0, at: NOW, type: "answer", text: "过程" }]);
    expect(store.query("SELECT * FROM chat_events WHERE turn_id = ?", id)).toHaveLength(1);
  });

  it("库版本过新：连续两次都降级，不会静默写入", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-future-"));
    dirs.push(dir);
    const db = historyDbPath(dir);
    const seed = new HistoryStore(db, NOW);
    seed.close();
    const raw = new DatabaseSync(db);
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    const w = new HistoryWriter({ dbPath: db, now: () => NOW });
    writers.push(w);
    expect(w.beginTurn(turnRow("unbound:u1"))).toBeUndefined();
    expect(w.beginTurn(turnRow("unbound:u1"))).toBeUndefined();
    expect(w.health().problem).toContain("版本");
  });
});
