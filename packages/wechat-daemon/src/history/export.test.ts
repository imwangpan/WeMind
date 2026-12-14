import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { describeAttachments, exportHistory, localTime, renderTurnMarkdown } from "./export.js";
import { HistoryStore, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];
const NOW = 1_700_000_000_000;

function open(): { s: HistoryStore; dir: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-export-"));
  dirs.push(d);
  const s = new HistoryStore(historyDbPath(d), NOW);
  stores.push(s);
  return { s, dir: d };
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function addTurn(
  s: HistoryStore,
  sid: string,
  input: string,
  answer: string,
  startedAt = NOW,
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
  s.insertEvents(id, [
    {
      seq: 1,
      at: startedAt + 10,
      type: "tool",
      toolId: "t1",
      text: "查询日志",
      detail: "brain grep 报错",
    },
    { seq: 2, at: startedAt + 20, type: "answer", text: answer },
  ]);
  s.finalizeTurn(id, {
    status: "ok",
    sentText: answer,
    endedAt: startedAt + 30,
    durationMs: 30,
  });
  return id;
}

describe("renderTurnMarkdown / describeAttachments", () => {
  it("一轮里有时间、输入、输出、Agent 和过程事件", () => {
    const { s } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    const id = addTurn(s, sid, "今天报错了吗", "报了三次");
    const turn = s.query<Record<string, unknown>>(
      "SELECT * FROM chat_turns WHERE id = ?",
      id,
    )[0] as never;
    const events = s.query<Record<string, unknown>>(
      "SELECT * FROM chat_events WHERE turn_id = ? ORDER BY seq",
      id,
    );
    const md = renderTurnMarkdown(turn, events as never);
    expect(md).toContain("今天报错了吗");
    expect(md).toContain("报了三次");
    expect(md).toContain("brain");
    expect(md).toContain("查询日志");
    expect(md).toContain("<details>");
  });

  it("附件按类型 + messageId 描述，不假装有内容", () => {
    expect(describeAttachments(JSON.stringify([{ kind: "image", messageId: "m1" }]))).toContain(
      "图片",
    );
    expect(describeAttachments(JSON.stringify([{ kind: "image", messageId: "m1" }]))).toContain(
      "m1",
    );
    expect(
      describeAttachments(JSON.stringify([{ kind: "file", messageId: "m2", name: "a.pdf" }])),
    ).toContain("a.pdf");
    expect(describeAttachments("")).toBe("");
    expect(describeAttachments("不是 json")).toBe("");
  });

  it("本地时间不带毫秒、按本地时区渲染", () => {
    expect(localTime(NOW)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe("exportHistory", () => {
  it("markdown 整篇写出，文件名自动生成", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "你好", "在的");
    const r = exportHistory(s, {
      format: "md",
      out: path.join(dir, "out"),
      now: NOW,
    });
    expect(r.turns).toBe(1);
    expect(path.extname(r.path)).toBe(".md");
    const text = fs.readFileSync(r.path, "utf-8");
    expect(text).toContain("# 聊天记录");
    expect(text).toContain("回合数：1");
    expect(text).toContain("在的");
  });

  it("空范围也生成文件并写明没有记录", () => {
    const { s, dir } = open();
    const r = exportHistory(s, { format: "md", out: dir, now: NOW });
    expect(r.turns).toBe(0);
    expect(fs.readFileSync(r.path, "utf-8")).toContain("没有记录");
  });

  it("jsonl 每行是一轮，含 session/turn/events", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "你好", "在的");
    const out = path.join(dir, "log.jsonl");
    const r = exportHistory(s, { format: "jsonl", out, now: NOW });
    const lines = fs.readFileSync(out, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const row = JSON.parse(lines[0]!);
    expect(row.turn.agent).toBe("brain");
    expect(row.turn.input).toBe("你好");
    expect(row.session.shortId).toBe(0);
    expect(row.events).toHaveLength(2);
    expect(r.lastTurnId).toBeDefined();
  });

  it("增量导出只追加新回合，位点存在库里", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "第一轮", "好");
    const out = path.join(dir, "log.jsonl");
    const first = exportHistory(s, {
      format: "jsonl",
      out,
      incremental: true,
      now: NOW,
    });
    expect(first.turns).toBe(1);

    addTurn(s, sid, "第二轮", "好");
    const second = exportHistory(s, {
      format: "jsonl",
      out,
      incremental: true,
      now: NOW + 1000,
    });
    expect(second.turns).toBe(1);
    expect(second.appended).toBe(true);
    expect(fs.readFileSync(out, "utf-8").trim().split("\n")).toHaveLength(2);

    // 第三轮没有新记录：不动文件，也不报错。
    const third = exportHistory(s, {
      format: "jsonl",
      out,
      incremental: true,
      now: NOW + 2000,
    });
    expect(third.turns).toBe(0);
    expect(fs.readFileSync(out, "utf-8").trim().split("\n")).toHaveLength(2);
  });

  it("markdown 不支持增量，明确忽略而不是写半截", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "你好", "在的");
    const r = exportHistory(s, {
      format: "md",
      out: dir,
      incremental: true,
      now: NOW,
    });
    expect(r.appended).toBeUndefined();
    expect(fs.readFileSync(r.path, "utf-8")).toContain("# 聊天记录");
  });

  it("按会话与时间窗过滤", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "今天的", "好", NOW);
    addTurn(s, sid, "昨天的", "好", NOW - 86_400_000);
    const out = path.join(dir, "a.jsonl");
    const r = exportHistory(s, {
      format: "jsonl",
      out,
      from: NOW - 1000,
      now: NOW,
    });
    expect(r.turns).toBe(1);
    expect(fs.readFileSync(out, "utf-8")).toContain("今天的");
    expect(fs.readFileSync(out, "utf-8")).not.toContain("昨天的");
  });
});

describe("导出修复回归", () => {
  it("同一秒导出到目录不会互相覆盖", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "你好", "在的");
    const r1 = exportHistory(s, { format: "md", out: dir, now: NOW });
    const r2 = exportHistory(s, { format: "md", out: dir, now: NOW });
    expect(r2.path).not.toBe(r1.path);
    expect(fs.existsSync(r1.path)).toBe(true);
    expect(fs.existsSync(r2.path)).toBe(true);
  });

  it("非增量 jsonl 重新导出是覆盖而不是追加", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "你好", "在的");
    const out = path.join(dir, "records.jsonl");
    exportHistory(s, { format: "jsonl", out, now: NOW });
    exportHistory(s, { format: "jsonl", out, now: NOW });
    const lines = fs.readFileSync(out, "utf-8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
  });

  it("CSV 带 BOM，公式开头的内容按文本写", () => {
    const { s, dir } = open();
    const sid = s.ensureUnboundSession("u1", NOW);
    addTurn(s, sid, "=1+1", "@SUM(A1)");
    const r = exportHistory(s, { format: "csv", out: dir, now: NOW });
    const text = fs.readFileSync(r.path, "utf-8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("'=1+1");
    expect(text).toContain("'@SUM(A1)");
  });
});
