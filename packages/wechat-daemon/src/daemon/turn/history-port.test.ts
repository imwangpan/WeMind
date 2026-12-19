import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HistoryStore, historyDbPath } from "../../history/store.js";
import { createHistoryPort } from "./history-port.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];

function open(): HistoryStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-port-"));
  dirs.push(dir);
  const store = new HistoryStore(historyDbPath(dir), 1000);
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("createHistoryPort", () => {
  it("beginTurn 建行、入站 refs 落库、事件按 seq 写入、finalize 补齐", () => {
    const store = open();
    const port = createHistoryPort(store);
    const turn = port.beginTurn({
      userId: "u1",
      kind: "brain",
      agent: "brain",
      inputText: "用户原话",
      promptText: "拼好的提示",
      injected: "系统注入",
      messageId: "msg-1",
      inboundMsgs: 2,
      quote: { messageId: "svr-1", body: "原话" },
      startedAt: 1000,
      inboundRefs: [
        {
          messageId: "msg-1",
          direction: "in",
          userId: "u1",
          body: "用户原话",
          quote: { messageId: "svr-1", body: "原话" },
          media: { kind: "image", name: "a.png" },
          createdAt: 1000,
        },
        {
          messageId: "msg-2",
          direction: "in",
          userId: "u1",
          body: "第二句",
          createdAt: 1001,
        },
      ],
    });
    expect(turn.turnId).toEqual(expect.any(Number));
    turn.event({ type: "thinking", at: 1100, text: "想一下" });
    turn.event({ type: "tool", at: 1200, toolId: "t1", phase: "start", title: "读文件" });
    turn.recordMessageRef({
      messageId: "msg-3",
      direction: "in",
      userId: "u1",
      body: "追加",
      createdAt: 1300,
    });
    turn.finalize({
      status: "ok",
      sentText: "答完了",
      outMedia: 1,
      usage: { used: 2, size: 9 },
      endedAt: 2000,
      attempts: 1,
    });
    turn.finalize({ status: "failed", error: "不应覆盖", endedAt: 3000 });

    const row = store.query<any>("SELECT * FROM chat_turns WHERE id = ?", turn.turnId!)[0];
    expect(row).toMatchObject({
      user_id: "u1",
      status: "ok",
      input_text: "用户原话",
      sent_text: "答完了",
      out_media: 1,
      attempts: 1,
      usage_used: 2,
      usage_size: 9,
      ended_at: 2000,
      duration_ms: 1000,
    });
    expect(JSON.parse(row.quote)).toEqual({ messageId: "svr-1", body: "原话" });
    const events = store.query<any>(
      "SELECT * FROM chat_events WHERE turn_id = ? ORDER BY seq",
      turn.turnId!,
    );
    expect(events.map((e) => [e.seq, e.type, e.text])).toEqual([
      [0, "thinking", "想一下"],
      [1, "tool", "读文件"],
    ]);
    expect(store.query<any>("SELECT * FROM chat_message_refs ORDER BY message_id")).toHaveLength(3);
    const ref = store.findMessageById("msg-1", "u1");
    expect(ref).toMatchObject({ direction: "in", turnId: turn.turnId, body: "用户原话" });
    expect(ref?.quote).toEqual({ messageId: "svr-1", body: "原话" });
    expect(ref?.media).toEqual({ kind: "image", name: "a.png" });
    // 回合中追加的入站消息同步递增 inbound_msgs。
    expect(row.inbound_msgs).toBe(3);
  });

  it("同一入站消息重复 recordMessageRef 不重复增加 inbound_msgs", () => {
    const store = open();
    const turn = createHistoryPort(store).beginTurn({
      userId: "u1",
      kind: "task",
      agent: "worker",
      inputText: "第一条",
      inboundMsgs: 1,
      startedAt: 1000,
    });
    turn.recordMessageRef({
      messageId: "m-steer",
      direction: "in",
      userId: "u1",
      body: "插话",
      createdAt: 1100,
    });
    turn.recordMessageRef({
      messageId: "m-steer",
      direction: "in",
      userId: "u1",
      body: "插话重试",
      createdAt: 1200,
    });
    turn.finalize({ status: "ok", sentText: "收到", endedAt: 1300 });
    const row = store.query<any>(
      "SELECT inbound_msgs FROM chat_turns WHERE id = ?",
      turn.turnId!,
    )[0];
    expect(row.inbound_msgs).toBe(2);
    expect(
      store.query<any>("SELECT * FROM chat_message_refs WHERE message_id = ?", "m-steer"),
    ).toHaveLength(1);
  });

  it("记录库不可用/关闭时是不抛错的空句柄", () => {
    const store = open();
    store.close();
    const turn = createHistoryPort(store).beginTurn({
      userId: "u1",
      kind: "task",
      agent: "worker",
      inputText: "任务",
      startedAt: 1000,
    });
    expect(turn.turnId).toBeUndefined();
    expect(() => {
      turn.event({ type: "answer", at: 1, text: "x" });
      turn.recordMessageRef({ messageId: "m", direction: "in", userId: "u1", createdAt: 1 });
      turn.finalize({ status: "ok", sentText: "x", endedAt: 2 });
    }).not.toThrow();

    const noop = createHistoryPort(undefined).beginTurn({
      userId: "u1",
      kind: "brain",
      agent: "brain",
      inputText: "x",
    });
    expect(noop.turnId).toBeUndefined();
  });
  it("事件合并连续片段、限制 300 条、截断超长文本并脱敏 error", () => {
    const store = open();
    const turn = createHistoryPort(store).beginTurn({
      userId: "u1",
      kind: "brain",
      agent: "brain",
      inputText: "长期任务",
      startedAt: 1000,
    });
    turn.event({ type: "answer", at: 1100, text: "第一段" });
    turn.event({ type: "answer", at: 1101, text: "第二段" });
    turn.event({ type: "thinking", at: 1102, text: "x".repeat(5000) });
    for (let i = 0; i < 305; i += 1) {
      turn.event({
        type: "tool",
        at: 1200 + i,
        toolId: `t${i}`,
        phase: "start",
        title: `工具${i}`,
      });
    }
    turn.finalize({
      status: "failed",
      error: `sk-1234567890abcdef ${"e".repeat(5000)}`,
      endedAt: 2000,
    });
    const events = store.query<any>(
      "SELECT * FROM chat_events WHERE turn_id = ? ORDER BY seq",
      turn.turnId!,
    );
    expect(events).toHaveLength(300);
    expect(events[0].text).toBe("第一段第二段");
    expect(events[1].text.length).toBeLessThanOrEqual(4001);
    expect(events.every((e) => (e.text?.length ?? 0) <= 4001)).toBe(true);
    const row = store.query<any>("SELECT * FROM chat_turns WHERE id = ?", turn.turnId!)[0];
    expect(row.error.length).toBeLessThanOrEqual(4001);
    expect(row.error).not.toContain("1234567890abcdef");
  });

  it("finalize 后晚到的 recordMessageRef 不挂到旧回合；同 message_id 按用户隔离", () => {
    const store = open();
    const port = createHistoryPort(store);
    const turn1 = port.beginTurn({
      userId: "u1",
      kind: "brain",
      agent: "brain",
      inputText: "第一轮",
      inboundMsgs: 1,
      startedAt: 1000,
    });
    turn1.finalize({ status: "ok", sentText: "答完", endedAt: 2000 });
    turn1.recordMessageRef({
      messageId: "late-msg",
      direction: "in",
      userId: "u1",
      body: "晚到",
      createdAt: 2100,
    });
    expect(
      store.query<any>("SELECT * FROM chat_message_refs WHERE message_id = ?", "late-msg"),
    ).toHaveLength(0);
    expect(
      store.query<any>("SELECT inbound_msgs FROM chat_turns WHERE id = ?", turn1.turnId!)[0]
        .inbound_msgs,
    ).toBe(1);

    const turnA = port.beginTurn({
      userId: "u1",
      kind: "brain",
      agent: "brain",
      inputText: "A",
      inboundMsgs: 1,
      startedAt: 3000,
    });
    turnA.recordMessageRef({
      messageId: "same-id",
      direction: "in",
      userId: "u1",
      body: "用户A的话",
      createdAt: 3100,
    });
    const turnB = port.beginTurn({
      userId: "u2",
      kind: "brain",
      agent: "brain",
      inputText: "B",
      inboundMsgs: 1,
      startedAt: 3200,
    });
    turnB.recordMessageRef({
      messageId: "same-id",
      direction: "in",
      userId: "u2",
      body: "用户B的话",
      createdAt: 3300,
    });
    // schema 仍以 (message_id, direction) 唯一；但按用户隔离后，第二个用户不会被误判为「已记录」。
    expect(
      store.query<any>("SELECT * FROM chat_message_refs WHERE message_id = ?", "same-id"),
    ).toHaveLength(1);
    expect(
      store.query<any>("SELECT inbound_msgs FROM chat_turns WHERE id = ?", turnB.turnId!)[0]
        .inbound_msgs,
    ).toBe(2);
    turnA.finalize({ status: "ok", sentText: "A", endedAt: 3400 });
    turnB.finalize({ status: "ok", sentText: "B", endedAt: 3500 });
  });
});
