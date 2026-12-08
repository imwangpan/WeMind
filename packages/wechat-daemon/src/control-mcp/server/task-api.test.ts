import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createLogger } from "@wemind/wechat-ilink-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindLogger } from "../../shared/io/leveled-log.js";
import { findRecipientTask, initTasks, resetTasksForTest } from "../../tasks/task-manager.js";
import { handleTaskApi } from "./task-api.js";

const log = bindLogger(createLogger("control-task-api-test"));
let dir: string;

function seedTasks(): void {
  fs.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 1,
          userId: "owner-1",
          agent: "kiro",
          key: "task-1@owner-1",
          status: "waiting",
          turns: 1,
          startedAt: 1,
        },
        {
          id: 2,
          userId: "owner-1",
          agent: "kiro",
          key: "task-2@owner-1",
          status: "waiting",
          turns: 1,
          startedAt: 2,
        },
      ],
      nextId: { "owner-1": 3 },
    }),
  );
  resetTasksForTest(dir);
  initTasks(dir);
  // 测试要的是「本进程里活着的任务、消息按序排队」：running 才走 pendingInjects。
  // （waiting 在没有循环时等于「重启后的等回复」，injectTask 会拉进程续跑——不是这里要测的路径。）
  for (const id of [1, 2]) {
    const task = findRecipientTask("owner-1", id);
    if (task) task.status = "running";
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-api-"));
  seedTasks();
});

afterEach(() => {
  resetTasksForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

function call(source: "brain" | "worker" | "external", fromTaskId?: number, body: unknown = {}) {
  return handleTaskApi(
    {
      owner: "owner-1",
      source,
      ...(fromTaskId ? { fromTaskId } : {}),
      log,
    },
    body,
  );
}

describe("任务 API", () => {
  it("worker 不能派发或结束任务", () => {
    const dispatch = call("worker", 1, { action: "dispatch", instruction: "新任务" });
    expect(dispatch.ok).toBe(false);
    if (dispatch.ok) return;
    expect(dispatch.error.code).toBe("task_forbidden");

    const stop = call("worker", 1, { action: "stop", taskId: 2 });
    expect(stop.ok).toBe(false);
    if (stop.ok) return;
    expect(stop.error.code).toBe("task_forbidden");
  });

  it("worker 发消息带来源头，重复 requestId 不重复入队", () => {
    const first = call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "帮我看一下",
      requestId: "req-1",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data).toMatchObject({ taskId: 2, delivery: "queued", expectsReply: false });

    const queued = findRecipientTask("owner-1", 2)?.pendingInjects ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0]?.text).toContain("[协作消息");
    expect(queued[0]?.text).toContain("来自 #1");

    const again = call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "帮我看一下",
      requestId: "req-1",
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.data).toEqual(first.data);
    expect(findRecipientTask("owner-1", 2)?.pendingInjects).toHaveLength(1);
  });

  it("worker 没有请求头时可以用 body 的 fromTaskId 声明身份", () => {
    const res = call("worker", undefined, {
      action: "reply",
      taskId: 2,
      fromTaskId: 1,
      text: "body 身份",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ taskId: 2, delivery: "queued" });
  });

  it("worker 不能给自己发消息，也不能冒用别的任务编号", () => {
    const self = call("worker", 1, { action: "reply", taskId: 1, text: "self" });
    expect(self.ok).toBe(false);
    if (self.ok) return;
    expect(self.error.code).toBe("self_message_forbidden");

    const spoof = call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "spoof",
      fromTaskId: 2,
    });
    expect(spoof.ok).toBe(false);
    if (spoof.ok) return;
    expect(spoof.error.code).toBe("invalid_argument");
  });
});
