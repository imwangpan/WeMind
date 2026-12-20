import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { findEndedTaskById, searchEndedTasks } from "./task-restore-search.js";
import { HistoryStore, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];
const NOW = 1_700_000_000_000;

function open(): HistoryStore {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-restore-"));
  dirs.push(d);
  const s = new HistoryStore(historyDbPath(d), NOW);
  stores.push(s);
  return s;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function addTaskTurn(
  s: HistoryStore,
  opts: {
    taskId: number;
    sessionId: string;
    input: string;
    output: string;
    at: number;
    userId?: string;
    agent?: string;
    origin?: string;
    sessionRef?: string;
  },
): number {
  const userId = opts.userId ?? "u1";
  s.upsertSession({
    sessionId: opts.sessionId,
    userId,
    agent: opts.agent ?? "kiro",
    createdAt: opts.at,
    lastUsedAt: opts.at,
  });
  const id = s.insertTurn({
    sessionId: opts.sessionId,
    userId,
    kind: "task",
    origin: opts.origin ?? "user",
    agent: opts.agent ?? "kiro",
    sessionRef: opts.sessionRef ?? `task-${opts.taskId}@${userId}`,
    taskId: opts.taskId,
    status: "ok",
    inputText: opts.input,
    startedAt: opts.at,
  });
  s.finalizeTurn(id, {
    status: "ok",
    sentText: opts.output,
    endedAt: opts.at + 1000,
  });
  return id;
}

describe("task-restore-search", () => {
  it("按任务聚合：取最早输入做摘要、最近输出做片段，并统计轮数", () => {
    const s = open();
    s.upsertSession({
      sessionId: "sess-12",
      userId: "u1",
      agent: "kiro",
      title: "登录修复",
      createdAt: NOW,
      lastUsedAt: NOW + 2000,
    });
    addTaskTurn(s, {
      taskId: 12,
      sessionId: "sess-12",
      input: "修复登录失败",
      output: "第一步改完了",
      at: NOW,
    });
    addTaskTurn(s, {
      taskId: 12,
      sessionId: "sess-12",
      input: "再补个测试",
      output: "测试已经通过",
      at: NOW + 2000,
    });
    // 脑内对话不应算进任务候选
    s.upsertSession({
      sessionId: "brain-1",
      userId: "u1",
      agent: "brain",
      createdAt: NOW,
      lastUsedAt: NOW,
    });
    s.insertTurn({
      sessionId: "brain-1",
      userId: "u1",
      kind: "brain",
      agent: "brain",
      status: "ok",
      inputText: "修复登录失败",
      startedAt: NOW + 3000,
    });
    const c = findEndedTaskById(s, "u1", 12);
    expect(c).toMatchObject({
      taskId: 12,
      sessionId: "sess-12",
      agent: "kiro",
      title: "登录修复",
      summary: "修复登录失败",
      snippet: "测试已经通过",
      turns: 2,
      startedAt: NOW,
      lastAt: NOW + 2000,
    });
  });

  it("空查询列出最近结束的任务，并排除仍在任务表里的编号", () => {
    const s = open();
    addTaskTurn(s, {
      taskId: 1,
      sessionId: "sess-1",
      input: "旧任务",
      output: "旧结果",
      at: NOW,
    });
    addTaskTurn(s, {
      taskId: 2,
      sessionId: "sess-2",
      input: "新任务",
      output: "新结果",
      at: NOW + 1000,
    });

    const all = searchEndedTasks(s, { userId: "u1" });
    expect(all.total).toBe(2);
    expect(all.candidates.map((c) => c.taskId)).toEqual([2, 1]);

    const filtered = searchEndedTasks(s, { userId: "u1", activeTaskIds: [2] });
    expect(filtered.total).toBe(1);
    expect(filtered.candidates.map((c) => c.taskId)).toEqual([1]);
  });

  it("关键词按摘要/片段/编号匹配，中文可模糊命中，limit 与 total 分开", () => {
    const s = open();
    addTaskTurn(s, {
      taskId: 7,
      sessionId: "sess-7",
      input: "帮我排查支付回调超时",
      output: "已经定位到重试逻辑",
      at: NOW,
    });
    addTaskTurn(s, {
      taskId: 8,
      sessionId: "sess-8",
      input: "整理周报",
      output: "写好了",
      at: NOW + 1000,
    });

    expect(searchEndedTasks(s, { userId: "u1", query: "支付回调" }).candidates).toHaveLength(1);
    expect(searchEndedTasks(s, { userId: "u1", query: "支付回调" }).candidates[0]!.taskId).toBe(7);
    expect(searchEndedTasks(s, { userId: "u1", query: "#8" }).candidates[0]!.taskId).toBe(8);
    expect(searchEndedTasks(s, { userId: "u1", query: "重试" }).candidates[0]!.taskId).toBe(7);
    expect(searchEndedTasks(s, { userId: "u1", query: "完全无关" }).candidates).toEqual([]);

    const limited = searchEndedTasks(s, { userId: "u1", limit: 1 });
    expect(limited.total).toBe(2);
    expect(limited.candidates).toHaveLength(1);
    expect(limited.candidates[0]!.taskId).toBe(8);
  });

  it("纯编号只精确匹配该编号，不会把 #8 当成 #80 的子串", () => {
    const s = open();
    addTaskTurn(s, { taskId: 8, sessionId: "sess-8", input: "八号任务", output: "好", at: NOW });
    addTaskTurn(s, {
      taskId: 80,
      sessionId: "sess-80",
      input: "八十号任务",
      output: "好",
      at: NOW + 1000,
    });
    expect(
      searchEndedTasks(s, { userId: "u1", query: "#8" }).candidates.map((c) => c.taskId),
    ).toEqual([8]);
  });

  it("关键词只命中后面的回合时，仍统计整条任务的轮数、首末时间和最近片段", () => {
    const s = open();
    addTaskTurn(s, {
      taskId: 21,
      sessionId: "sess-21",
      input: "先看项目结构",
      output: "结构看完了",
      at: NOW,
    });
    addTaskTurn(s, {
      taskId: 21,
      sessionId: "sess-21",
      input: "登录接口改一下",
      output: "登录接口改好了",
      at: NOW + 2000,
    });
    addTaskTurn(s, {
      taskId: 21,
      sessionId: "sess-21",
      input: "补个测试",
      output: "测试通过",
      at: NOW + 4000,
    });
    const c = searchEndedTasks(s, { userId: "u1", query: "登录接口" }).candidates[0];
    expect(c).toMatchObject({
      taskId: 21,
      turns: 3,
      startedAt: NOW,
      lastAt: NOW + 4000,
      summary: "先看项目结构",
      snippet: "测试通过",
    });
  });

  it("只命中会话标题也能搜到，裸数字仍按关键词搜", () => {
    const s = open();
    s.upsertSession({
      sessionId: "sess-title",
      userId: "u1",
      agent: "kiro",
      title: "年度账单整理",
      createdAt: NOW,
      lastUsedAt: NOW,
    });
    addTaskTurn(s, {
      taskId: 31,
      sessionId: "sess-title",
      input: "把文件按年份归档",
      output: "已经归档",
      at: NOW,
    });
    addTaskTurn(s, {
      taskId: 32,
      sessionId: "sess-2026",
      input: "2026 年计划",
      output: "计划写好了",
      at: NOW + 1000,
    });
    expect(searchEndedTasks(s, { userId: "u1", query: "年度账单" }).candidates[0]?.taskId).toBe(31);
    expect(searchEndedTasks(s, { userId: "u1", query: "2026" }).candidates[0]?.taskId).toBe(32);
    // 粗筛也要排除仍在任务表里的编号
    expect(
      searchEndedTasks(s, { userId: "u1", query: "年度账单", activeTaskIds: [31] }).candidates,
    ).toEqual([]);
  });

  it("不同用户的任务互相隔离", () => {
    const s = open();
    addTaskTurn(s, {
      taskId: 3,
      sessionId: "sess-3",
      userId: "u2",
      input: "别人的任务",
      output: "别人的结果",
      at: NOW,
    });
    expect(searchEndedTasks(s, { userId: "u1" }).candidates).toEqual([]);
    expect(findEndedTaskById(s, "u1", 3)).toBeUndefined();
    expect(findEndedTaskById(s, "u2", 3)?.summary).toBe("别人的任务");
  });
});
