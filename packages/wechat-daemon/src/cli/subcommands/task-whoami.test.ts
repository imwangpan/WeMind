import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  root: "",
  accounts: [] as Array<{ key: string }>,
  defaultKey: "acc",
  ancestors: [] as number[],
}));

vi.mock("@wemind/wechat-ilink-core", () => ({
  accountDir: (key: string) => path.join(hoisted.root, key),
  listAccounts: () => hoisted.accounts,
}));

vi.mock("../cli-context.js", () => ({
  pickKey: (sel?: string) => sel ?? hoisted.defaultKey,
}));

vi.mock("../../shared/process/process-tree.js", () => ({
  ancestorPids: () => hoisted.ancestors,
}));

import { cmdTaskWhoami, parseTaskJsonArgs } from "./cli-task-api.js";

const oldTaskId = process.env.WEMIND_TASK_ID;

function writeStore(account: string): void {
  const dir = path.join(hoisted.root, account);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      version: 1,
      nextId: { u1: 8 },
      tasks: [
        {
          id: 7,
          userId: "u1",
          agent: "kiro",
          key: "task-7@u1",
          status: "running",
          turns: 1,
          startedAt: 1,
          summary: "修复评审问题",
        },
      ],
    }),
    "utf8",
  );
}

function writeWorker(account: string, pid: number, taskId: number): void {
  const dir = path.join(hoisted.root, account);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "workers.pid.json"),
    JSON.stringify([{ pid, agent: "kiro", bin: "node", args: [], state: "busy", taskId }]),
    "utf8",
  );
}

beforeEach(() => {
  hoisted.root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-whoami-"));
  hoisted.accounts = [{ key: "acc" }];
  hoisted.defaultKey = "acc";
  hoisted.ancestors = [];
  delete process.env.WEMIND_TASK_ID;
  delete process.env.WECHAT_ACCOUNT;
});

afterEach(() => {
  process.env.WEMIND_TASK_ID = oldTaskId;
  if (oldTaskId === undefined) delete process.env.WEMIND_TASK_ID;
  fs.rmSync(hoisted.root, { recursive: true, force: true });
});

describe("task-whoami", () => {
  it("WEMIND_TASK_ID 命中：返回编号、账号和任务详情", () => {
    writeStore("acc");
    writeWorker("acc", 555, 7);
    process.env.WEMIND_TASK_ID = "7";
    const data = JSON.parse(cmdTaskWhoami(undefined, undefined, true));
    expect(data).toMatchObject({
      ok: true,
      task_id: 7,
      account: "acc",
      agent: "kiro",
      summary: "修复评审问题",
      status: "running",
    });
  });

  it("父进程链命中：沿 workers.pid.json 找到当前任务", () => {
    writeStore("acc");
    writeWorker("acc", 555, 7);
    hoisted.ancestors = [444, 555];
    const data = JSON.parse(cmdTaskWhoami(undefined, undefined, true));
    expect(data).toMatchObject({
      task_id: 7,
      account: "acc",
      agent: "kiro",
      summary: "修复评审问题",
    });
  });

  it("显式 --task 指定编号", () => {
    writeStore("acc");
    const data = JSON.parse(cmdTaskWhoami(undefined, 7, true));
    expect(data).toMatchObject({ task_id: 7, account: "acc", summary: "修复评审问题" });
    const parsed = parseTaskJsonArgs(["--task", "7", "--json"]);
    expect(parsed.task).toBe(7);
    expect(parsed.json).toBe(true);
    expect(parseTaskJsonArgs(["--task", "0"]).error?.code).toBe("invalid_argument");
  });

  it("env 和父进程链都没有 → task_id: null，附下一步提示", () => {
    const data = JSON.parse(cmdTaskWhoami(undefined, undefined, true));
    expect(data.task_id).toBeNull();
    expect(data.hint).toContain("--task");
    expect(cmdTaskWhoami()).toContain("task_id: null");
  });
});
