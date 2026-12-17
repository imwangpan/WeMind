import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  root: "",
  accounts: [] as Array<{ key: string }>,
  ancestors: [] as number[],
}));

vi.mock("@wemind/wechat-ilink-core", () => ({
  accountDir: (key: string) => `${hoisted.root}/${key}`,
  listAccounts: () => hoisted.accounts,
}));

vi.mock("../shared/process/process-tree.js", () => ({
  ancestorPids: () => hoisted.ancestors,
}));

import {
  activeTaskBlockMessage,
  checkActiveApplyTasks,
  detectCurrentApplyTask,
} from "./apply-tasks.js";

const dirs: string[] = [];

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-apply-tasks-"));
  dirs.push(root);
  hoisted.root = root;
  hoisted.accounts = [{ key: "acc" }];
  hoisted.ancestors = [999];
});

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeTasks(account: string, tasks: Array<Partial<Record<string, unknown>>>): void {
  const dir = path.join(hoisted.root, account);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      version: 1,
      tasks: tasks.map((task, index) => ({
        id: index + 1,
        userId: "user",
        agent: "pi",
        key: `task-${index + 1}@user`,
        status: "pending",
        turns: 0,
        startedAt: 0,
        ...task,
      })),
      nextId: {},
    }),
    "utf8",
  );
}

function writeWorkers(account: string, records: Array<Partial<Record<string, unknown>>>): void {
  const dir = path.join(hoisted.root, account);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "workers.pid.json"),
    JSON.stringify(
      records.map((record) => ({
        pid: 999,
        agent: "pi",
        bin: "pi",
        args: [],
        shell: true,
        state: "busy",
        startedAt: 1,
        writtenAt: 1,
        ...record,
      })),
    ),
    "utf8",
  );
}

describe("current apply task detection", () => {
  it("recognizes the busy worker ancestor and its task id", () => {
    writeWorkers("acc", [
      { pid: 123, taskId: 5 },
      { pid: 999, taskId: 69 },
    ]);
    expect(detectCurrentApplyTask()).toEqual({ account: "acc", taskId: 69 });
  });

  it("ignores idle workers and processes that are not ancestors", () => {
    hoisted.ancestors = [123];
    writeWorkers("acc", [{ pid: 999, taskId: 69 }]);
    expect(detectCurrentApplyTask()).toBeUndefined();

    hoisted.ancestors = [999];
    writeWorkers("acc", [{ pid: 999, state: "idle", taskId: 69 }]);
    expect(detectCurrentApplyTask()).toBeUndefined();
  });

  it("uses explicit task env only when both task id and account are present", () => {
    expect(detectCurrentApplyTask({ WEMIND_TASK_ID: "7", WECHAT_ACCOUNT: "envacc" })).toEqual({
      account: "envacc",
      taskId: 7,
    });
    expect(detectCurrentApplyTask({ WEMIND_TASK_ID: "7" })).toBeUndefined();
    expect(
      detectCurrentApplyTask({ WEMIND_TASK_ID: "bad", WECHAT_ACCOUNT: "envacc" }),
    ).toBeUndefined();
    expect(
      detectCurrentApplyTask({ WEMIND_TASK_ID: "7", WECHAT_ACCOUNT: "envacc" }, "other"),
    ).toBeUndefined();
    expect(
      detectCurrentApplyTask({ WEMIND_TASK_ID: "7", WECHAT_ACCOUNT: "envacc" }, "envacc"),
    ).toEqual({ account: "envacc", taskId: 7 });
  });

  it("limits pid-record detection to the selected account", () => {
    hoisted.accounts = [{ key: "acc" }, { key: "other" }];
    hoisted.ancestors = [999];
    writeWorkers("acc", [{ pid: 999, taskId: 5 }]);
    writeWorkers("other", [{ pid: 999, taskId: 6 }]);

    expect(detectCurrentApplyTask({}, "acc")).toEqual({ account: "acc", taskId: 5 });
    expect(detectCurrentApplyTask({}, "other")).toEqual({ account: "other", taskId: 6 });
    expect(detectCurrentApplyTask({}, "missing")).toBeUndefined();
  });
});

describe("checkActiveApplyTasks", () => {
  it("skips the executor task but still counts other active tasks (waiting does not block)", () => {
    writeTasks("acc", [
      { id: 69, status: "running" },
      { id: 70, status: "pending" },
      { id: 71, status: "waiting" },
      { id: 72, status: "interrupted" },
    ]);
    expect(checkActiveApplyTasks({ account: "acc", taskId: 69 })).toEqual({
      count: 1,
      errors: [],
    });
    expect(checkActiveApplyTasks()).toEqual({ count: 2, errors: [] });
  });

  it("only excludes a task with the same account and id", () => {
    hoisted.accounts = [{ key: "acc" }, { key: "other" }];
    writeTasks("acc", [{ id: 69, status: "running" }]);
    writeTasks("other", [{ id: 69, status: "running" }]);
    expect(checkActiveApplyTasks({ account: "acc", taskId: 69 })).toEqual({
      count: 1,
      errors: [],
    });
    expect(checkActiveApplyTasks({ account: "missing", taskId: 69 }).count).toBe(2);
  });

  it("reports unreadable task stores as errors instead of silently assuming empty", () => {
    writeTasks("acc", [{ id: 69, status: "running" }]);
    hoisted.accounts.push({ key: "broken" });
    const brokenDir = path.join(hoisted.root, "broken");
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, "tasks.json"), "{broken", "utf8");
    const check = checkActiveApplyTasks({ account: "acc", taskId: 69 });
    expect(check.count).toBe(0);
    expect(check.errors).toHaveLength(1);
    expect(activeTaskBlockMessage(check, false, "--force")).toContain("无法确认未完成任务");
    expect(activeTaskBlockMessage(check, true, "--force")).toBeNull();
  });
});
