import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  emptyTaskStore,
  loadTaskStore,
  markInterrupted,
  removeTask,
  saveTaskStore,
  takeNextId,
  taskStorePath,
  upsertTask,
  type StoredTask,
} from "./task-store.js";

/**
 * 任务表写入磁盘只服务一件事：**daemon 重启后能续跑**（编号不归零、未完成的标「待继续」）。
 * 所以这里钉死三件事：往返不丢字段、坏文件降级为空表（不阻塞启动）、编号只增不复用。
 */

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-tstore-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const task = (over: Partial<StoredTask> = {}): StoredTask => ({
  id: 1,
  userId: "u1",
  agent: "kiro",
  key: "task-1@u1",
  status: "running",
  turns: 2,
  startedAt: 111,
  ...over,
});

describe("task-store 往返", () => {
  it("缺文件 → 空表（不是抛错）", () => {
    expect(loadTaskStore(dir)).toEqual({ version: 1, tasks: [], nextId: {} });
  });

  it("写→读 不丢字段（含 lastOutput/cwd/nextId）", () => {
    const s = emptyTaskStore();
    upsertTask(s, task({ lastOutput: "🤖【任务】做了一半", cwd: "D:\\proj" }));
    s.nextId.u1 = 3;
    saveTaskStore(s, dir);
    const back = loadTaskStore(dir);
    expect(back.tasks).toHaveLength(1);
    expect(back.tasks[0]).toMatchObject({
      id: 1,
      agent: "kiro",
      key: "task-1@u1",
      status: "running",
      turns: 2,
      lastOutput: "🤖【任务】做了一半",
      cwd: "D:\\proj",
    });
    expect(back.nextId).toEqual({ u1: 3 });
  });

  it("坏 JSON / 数组 / 缺字段的行 → 降级为空表或不收该行（绝不阻塞启动）", () => {
    fs.writeFileSync(taskStorePath(dir), "{ 这不是 JSON", "utf-8");
    expect(loadTaskStore(dir).tasks).toEqual([]);
    fs.writeFileSync(taskStorePath(dir), "[1,2,3]", "utf-8");
    expect(loadTaskStore(dir).tasks).toEqual([]);
    fs.writeFileSync(
      taskStorePath(dir),
      JSON.stringify({ tasks: [{ id: "x" }, { id: 2, userId: "u1", status: "什么鬼" }] }),
      "utf-8",
    );
    const back = loadTaskStore(dir);
    expect(back.tasks.map((t) => t.id)).toEqual([2]);
    expect(back.tasks[0].status).toBe("interrupted"); // 认不出的状态按「待继续」处理（保守：宁可让用户按继续）
    expect(back.tasks[0].key).toBe("task-2@u1"); // 缺 key 按约定补
  });

  it("summary 可选字段：写→读往返；旧文件缺省；类型不对丢弃", () => {
    const s = emptyTaskStore();
    upsertTask(s, task({ summary: "修复评审问题" }));
    saveTaskStore(s, dir);
    expect(loadTaskStore(dir).tasks[0].summary).toBe("修复评审问题");

    const legacy = emptyTaskStore();
    upsertTask(legacy, task());
    saveTaskStore(legacy, dir);
    const old = loadTaskStore(dir);
    expect(old.tasks[0]).not.toHaveProperty("summary");

    fs.writeFileSync(
      taskStorePath(dir),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "running",
            turns: 0,
            startedAt: 0,
            summary: 123,
          },
          {
            id: 2,
            userId: "u1",
            agent: "kiro",
            key: "task-2@u1",
            status: "running",
            turns: 0,
            startedAt: 0,
            summary: "   ",
          },
        ],
        nextId: {},
      }),
    );
    const bad = loadTaskStore(dir).tasks;
    expect(bad[0]).not.toHaveProperty("summary");
    expect(bad[1]).not.toHaveProperty("summary");
  });
});

describe("重启语义", () => {
  it("markInterrupted：只有 running → interrupted；waiting（已出完结果）原样保留", () => {
    const s = emptyTaskStore();
    s.tasks = [
      task({ id: 1, status: "running" }),
      task({ id: 2, status: "waiting" }),
      task({ id: 3, status: "interrupted" }),
    ];
    const hit = markInterrupted(s);
    expect(hit.map((t) => t.id)).toEqual([1]);
    expect(s.tasks.map((t) => t.status)).toEqual(["interrupted", "waiting", "interrupted"]);
  });

  it("pending 从未启动、没有会话可续：重启时直接丢弃", () => {
    const s = emptyTaskStore();
    s.tasks = [task({ id: 1, status: "pending" }), task({ id: 2, status: "running" })];
    const hit = markInterrupted(s);
    expect(hit.map((t) => t.id)).toEqual([2]);
    expect(s.tasks.map((t) => t.id)).toEqual([2]);
  });

  it("编号按用户单调递增、不复用；表里的编号也计入 nextId（半截文件/手改不发号撞车）", () => {
    const s = emptyTaskStore();
    expect(takeNextId(s, "u1")).toBe(1);
    expect(takeNextId(s, "u1")).toBe(2);
    expect(takeNextId(s, "u2")).toBe(1); // 各自独立
    s.tasks = [task({ id: 9, userId: "u1" }), task({ id: 4, userId: "u2" })];
    saveTaskStore(s, dir);
    const back = loadTaskStore(dir);
    expect(takeNextId(back, "u1")).toBe(10); // 表里已有 9 → 下一个 10，绝不发 1
    expect(takeNextId(back, "u2")).toBe(5);
  });

  it("removeTask 只删指定编号", () => {
    const s = emptyTaskStore();
    s.tasks = [task({ id: 1 }), task({ id: 2 })];
    expect(removeTask(s, 1)).toBe(true);
    expect(removeTask(s, 1)).toBe(false);
    expect(s.tasks.map((t) => t.id)).toEqual([2]);
  });

  it("upsertTask 覆盖同编号、追加新编号（顺序稳定）", () => {
    const s = emptyTaskStore();
    upsertTask(s, task({ id: 1, turns: 1 }));
    upsertTask(s, task({ id: 2, turns: 1 }));
    upsertTask(s, task({ id: 1, turns: 5 }));
    expect(s.tasks.map((t) => [t.id, t.turns])).toEqual([
      [1, 5],
      [2, 1],
    ]);
  });
});

describe("任务用量", () => {
  it("写盘再读回不丢", () => {
    const s = emptyTaskStore();
    upsertTask(s, task({ id: 1, usage: { used: 12_300, size: 200_000, at: 99 } }));
    saveTaskStore(s, dir);
    expect(loadTaskStore(dir).tasks[0].usage).toEqual({ used: 12_300, size: 200_000, at: 99 });
  });

  it("坏 usage 只当没存，不影响同一张表的其他任务", () => {
    fs.writeFileSync(
      taskStorePath(dir),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "pi",
            key: "k1",
            status: "waiting",
            turns: 1,
            startedAt: 1,
            usage: { used: "x" },
          },
          {
            id: 2,
            userId: "u1",
            agent: "pi",
            key: "k2",
            status: "waiting",
            turns: 1,
            startedAt: 2,
          },
        ],
        nextId: { u1: 3 },
      }),
      "utf-8",
    );
    const loaded = loadTaskStore(dir);
    expect(loaded.tasks.map((t) => t.id)).toEqual([1, 2]);
    expect(loaded.tasks[0].usage).toBeUndefined();
  });
});
