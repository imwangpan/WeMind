import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  HistoryStore,
  historyDbPath,
  HISTORY_SCHEMA_VERSION,
  SHORT_ID_BASE,
  UNBOUND_PREFIX,
} from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-store-"));
  dirs.push(d);
  return d;
}

function open(dir: string, now = 1_700_000_000_000): HistoryStore {
  const s = new HistoryStore(historyDbPath(dir), now);
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function turnRow(
  sessionId: string,
  startedAt: number,
  inputText = "你好",
  status: "running" | "ok" = "running",
) {
  return {
    sessionId,
    userId: "u1",
    kind: "brain" as const,
    agent: "brain",
    status,
    inputText,
    startedAt,
  };
}

describe("建库与迁移", () => {
  it("新库建好表并写入 schema 版本", () => {
    const s = open(tmp());
    expect(s.problem).toBeUndefined();
    expect(
      s
        .query<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
        )
        .map((r) => r.name),
    ).toEqual(
      expect.arrayContaining([
        "chat_events",
        "chat_fts",
        "chat_history_meta",
        "chat_sessions",
        "chat_turns",
      ]),
    );
    expect(s.query<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(
      HISTORY_SCHEMA_VERSION,
    );
  });

  it("库版本高于程序时只读降级并说明原因", () => {
    const dir = tmp();
    const s = open(dir);
    s.query("PRAGMA user_version = 99");
    s.close();
    stores.pop();
    const older = open(dir);
    expect(older.problem).toContain("99");
  });

  it("重复打开同一个库不重建表（幂等）", () => {
    const dir = tmp();
    const a = open(dir);
    a.insertTurn(turnRow(a.ensureUnboundSession("u1", 1), 1));
    a.close();
    stores.pop();
    const b = open(dir);
    expect(b.countTurns()).toBe(1);
  });
});

describe("会话", () => {
  it("真实会话从 8000 起按序分配短编号，兜底会话固定 0", () => {
    const s = open(tmp());
    expect(s.ensureUnboundSession("u1", 1)).toBe(`${UNBOUND_PREFIX}u1`);
    s.upsertSession({
      sessionId: "s-a",
      userId: "u1",
      agent: "brain",
      createdAt: 1,
      lastUsedAt: 2,
    });
    s.upsertSession({
      sessionId: "s-b",
      userId: "u1",
      agent: "brain",
      createdAt: 1,
      lastUsedAt: 2,
    });
    expect(s.shortIdOf("s-a")).toBe(SHORT_ID_BASE);
    expect(s.shortIdOf("s-b")).toBe(SHORT_ID_BASE + 1);
    expect(s.shortIdOf(`${UNBOUND_PREFIX}u1`)).toBe(0);
    // 不同用户各自从 8000 起，编号不串
    s.upsertSession({
      sessionId: "s-c",
      userId: "u2",
      agent: "brain",
      createdAt: 1,
      lastUsedAt: 2,
    });
    expect(s.shortIdOf("s-c")).toBe(SHORT_ID_BASE);
  });

  it("重复登记同一会话不改编号，只刷新最近使用时间与标签", () => {
    const s = open(tmp());
    s.upsertSession({
      sessionId: "s-a",
      userId: "u1",
      agent: "brain",
      createdAt: 1,
      lastUsedAt: 2,
    });
    s.upsertSession({
      sessionId: "s-a",
      userId: "u1",
      agent: "brain",
      label: "项目A",
      createdAt: 1,
      lastUsedAt: 99,
    });
    expect(s.shortIdOf("s-a")).toBe(SHORT_ID_BASE);
    const row = s.query<{ label: string; last_used_at: number }>(
      "SELECT label, last_used_at FROM chat_sessions WHERE session_id = 's-a'",
    )[0];
    expect(row).toMatchObject({ label: "项目A", last_used_at: 99 });
    expect(s.sessionIdByShortId("u1", SHORT_ID_BASE)).toBe("s-a");
  });
});

describe("回合与事件", () => {
  it("先写后跑：起始行 status=running、ended_at 为空；收尾补齐输出与用量", () => {
    const s = open(tmp());
    const sid = s.ensureUnboundSession("u1", 1);
    const id = s.insertTurn({
      ...turnRow(sid, 100, "帮我看日志"),
      promptChars: 12,
    });
    const t = s.query<any>("SELECT * FROM chat_turns WHERE id = ?", id)[0];
    expect(t).toMatchObject({
      status: "running",
      input_text: "帮我看日志",
      prompt_chars: 12,
    });
    expect(t.ended_at).toBeNull();

    s.finalizeTurn(id, {
      status: "ok",
      sentText: "看过了",
      endedAt: 4000,
      durationMs: 3900,
      usageUsed: 10,
      usageSize: 100,
      attempts: 1,
    });
    const done = s.query<any>("SELECT * FROM chat_turns WHERE id = ?", id)[0];
    expect(done).toMatchObject({
      status: "ok",
      sent_text: "看过了",
      ended_at: 4000,
      duration_ms: 3900,
      usage_used: 10,
      usage_size: 100,
      attempts: 1,
    });
  });

  it("事件按 seq 排序写入，删回合时级联清掉事件", () => {
    const s = open(tmp());
    const sid = s.ensureUnboundSession("u1", 1);
    const id = s.insertTurn(turnRow(sid, 100, "你好", "ok"));
    s.insertEvents(id, [
      {
        seq: 2,
        at: 20,
        type: "tool",
        toolId: "t1",
        text: "读文件",
        detail: "start",
      },
      { seq: 1, at: 10, type: "answer", text: "好的" },
    ]);
    expect(
      s
        .query<{ seq: number }>("SELECT seq FROM chat_events WHERE turn_id = ? ORDER BY seq", id)
        .map((r) => r.seq),
    ).toEqual([1, 2]);
    s.deleteTurnsBefore(200);
    expect(s.countTurns()).toBe(0);
    expect(s.query<{ n: number }>("SELECT COUNT(*) AS n FROM chat_events")[0]?.n).toBe(0);
  });

  it("崩溃恢复把 running 标成 interrupted 并补结束时间", () => {
    const s = open(tmp());
    const sid = s.ensureUnboundSession("u1", 1);
    s.insertTurn(turnRow(sid, 100));
    expect(s.sweepRunningTurns(5000)).toBe(1);
    const t = s.query<any>("SELECT status, error, ended_at FROM chat_turns")[0];
    expect(t.status).toBe("interrupted");
    expect(t.error).toContain("进程重启");
    expect(t.ended_at).toBe(5000);
    expect(s.sweepRunningTurns(6000)).toBe(0);
  });

  it("misspelled 外键：挂到不存在的会话会直接失败（不产生孤儿回合）", () => {
    const s = open(tmp());
    expect(() => s.insertTurn(turnRow("no-such-session", 1))).toThrow();
  });
});

describe("清理与统计", () => {
  it("按时间删 + 无人认领的会话一起清掉，兜底会话保留", () => {
    const s = open(tmp());
    const unbound = s.ensureUnboundSession("u1", 1);
    s.upsertSession({
      sessionId: "s-old",
      userId: "u1",
      agent: "brain",
      createdAt: 1,
      lastUsedAt: 1,
    });
    s.insertTurn(turnRow("s-old", 1, "你好", "ok"));
    s.insertTurn(turnRow(unbound, 9_999, "你好", "ok"));
    s.deleteTurnsBefore(1000);
    expect(s.countTurns()).toBe(1);
    expect(s.shortIdOf("s-old")).toBeUndefined();
    expect(s.shortIdOf(unbound)).toBe(0);
  });

  it("按体积删最旧的，且事件数如实返回", () => {
    const s = open(tmp());
    const sid = s.ensureUnboundSession("u1", 1);
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      const id = s.insertTurn(turnRow(sid, i + 1, `第${i}轮`, "ok"));
      s.insertEvents(id, [{ seq: 1, at: i, type: "answer", text: "x" }]);
      ids.push(id);
    }
    const r = s.deleteOldestTurns(2);
    expect(r).toEqual({ turns: 2, events: 2 });
    expect(
      s.query<{ id: number }>("SELECT id FROM chat_turns ORDER BY id").map((x) => x.id),
    ).toEqual([ids[2], ids[3], ids[4]]);
  });

  it("meta 可读写，oldestTurnAt/countTurnsBefore 给出正确边界", () => {
    const s = open(tmp());
    const sid = s.ensureUnboundSession("u1", 1);
    s.insertTurn(turnRow(sid, 100));
    s.insertTurn(turnRow(sid, 200));
    expect(s.metaGet("k")).toBeUndefined();
    s.metaSet("k", "v");
    expect(s.metaGet("k")).toBe("v");
    s.metaSet("k", "v2");
    expect(s.metaGet("k")).toBe("v2");
    expect(s.oldestTurnAt()).toBe(100);
    expect(s.countTurnsBefore(150)).toBe(1);
    expect(s.countTurnsBefore(50)).toBe(0);
  });
});
