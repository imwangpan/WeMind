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
          sessionId: "sess-api-1",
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

function call(
  source: "brain" | "worker" | "external",
  fromTaskId?: number,
  body: unknown = {},
  onTaskStopped?: (id: number | "all" | undefined) => number,
) {
  return handleTaskApi(
    {
      owner: "owner-1",
      source,
      ...(fromTaskId ? { fromTaskId } : {}),
      log,
      ...(onTaskStopped ? { onTaskStopped } : {}),
    },
    body,
  );
}

describe("任务 API", () => {
  it("worker 不能派发或结束任务", async () => {
    const dispatch = await call("worker", 1, { action: "dispatch", instruction: "新任务" });
    expect(dispatch.ok).toBe(false);
    if (dispatch.ok) return;
    expect(dispatch.error.code).toBe("task_forbidden");

    const stop = await call("worker", 1, { action: "stop", taskId: 2 });
    expect(stop.ok).toBe(false);
    if (stop.ok) return;
    expect(stop.error.code).toBe("task_forbidden");
  });

  it("worker 发消息带来源头，重复 requestId 不重复入队", async () => {
    const first = await call("worker", 1, {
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

    const again = await call("worker", 1, {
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

  it("任务运行中且 agent 支持 steering：reply 返回 steered，不往队列塞", async () => {
    const task = findRecipientTask("owner-1", 2)!;
    task.conn = {
      steer: async () => "injected",
    } as never;
    const res = await call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "插一句",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ taskId: 2, delivery: "steered" });
    expect(findRecipientTask("owner-1", 2)?.pendingInjects ?? []).toHaveLength(0);
  });

  it("worker 没有请求头时可以用 body 的 fromTaskId 声明身份", async () => {
    const res = await call("worker", undefined, {
      action: "reply",
      taskId: 2,
      fromTaskId: 1,
      text: "body 身份",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data).toMatchObject({ taskId: 2, delivery: "queued" });
  });

  it("同一 requestId 但请求体不同 → request_conflict，不串消息", async () => {
    const first = await call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "第一条",
      requestId: "req-conflict",
    });
    expect(first.ok).toBe(true);
    const conflict = await call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "第二条",
      requestId: "req-conflict",
    });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe("request_conflict");
    expect(findRecipientTask("owner-1", 2)?.pendingInjects).toHaveLength(1);
  });

  it("列表默认给最新 50 条，旧任务不会把新任务挤出窗口", async () => {
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: Array.from({ length: 60 }, (_, i) => ({
          id: i + 1,
          userId: "owner-1",
          agent: "kiro",
          key: `task-${i + 1}@owner-1`,
          status: "waiting",
          turns: 1,
          startedAt: i + 1,
        })),
        nextId: { "owner-1": 61 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const res = await call("external", undefined, { action: "list" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const tasks = res.data as { tasks: Array<{ taskId: number }> };
    expect(tasks.tasks).toHaveLength(50);
    expect(tasks.tasks[0]?.taskId).toBe(11);
    expect(tasks.tasks.at(-1)?.taskId).toBe(60);
  });

  it("taskId / limit 只接受真正的正整数", async () => {
    const badId = await call("external", undefined, { action: "show", taskId: true });
    expect(badId.ok).toBe(false);
    if (badId.ok) return;
    expect(badId.error.code).toBe("invalid_argument");

    const badHex = await call("external", undefined, { action: "show", taskId: "0x10" });
    expect(badHex.ok).toBe(false);

    const badLimit = await call("external", undefined, { action: "list", limit: true });
    expect(badLimit.ok).toBe(true);
    if (!badLimit.ok) return;
    expect((badLimit.data as { tasks: unknown[] }).tasks).toHaveLength(2);
  });

  it("expectsReply 必须有发送方身份，否则明确报参数错误", async () => {
    const res = await call("external", undefined, {
      action: "reply",
      taskId: 2,
      text: "回我",
      expectsReply: true,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe("invalid_argument");
  });

  it("协作消息正文上限 16000 字，任务说明仍限制 4000 字", async () => {
    const ok = await call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "字".repeat(16_000),
    });
    expect(ok.ok).toBe(true);

    const tooLong = await call("worker", 1, {
      action: "reply",
      taskId: 2,
      text: "字".repeat(16_001),
    });
    expect(tooLong.ok).toBe(false);
    if (tooLong.ok) return;
    expect(tooLong.error.code).toBe("invalid_argument");
    expect(tooLong.error.message).toContain("消息正文 16001 字，超过上限 16000");

    const instruction = await call("brain", undefined, {
      action: "dispatch",
      instruction: "字".repeat(4_001),
    });
    expect(instruction.ok).toBe(false);
    if (instruction.ok) return;
    expect(instruction.error.message).toContain("任务说明 4001 字，超过上限 4000");
  });

  it("stop 成功后调用 onTaskStopped 清理媒体/暂存", async () => {
    const seen: Array<number | "all" | undefined> = [];
    const res = await call("external", undefined, { action: "stop", taskId: 2 }, (id) => {
      seen.push(id);
      return 2;
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(seen).toEqual([2]);
    expect(res.data).toMatchObject({ text: expect.stringContaining("清理 2 个") });
  });

  it("stop taskIds 只清理真正停掉的任务，不误清失败编号", async () => {
    const seen: Array<number | "all" | undefined> = [];
    const res = await call("external", undefined, { action: "stop", taskIds: [2, 99] }, (id) => {
      seen.push(id);
      return 1;
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(seen).toEqual([2]);
  });

  it("mode=stop 只叫停，不走「结束」的清理", async () => {
    const seen: Array<number | "all" | undefined> = [];
    const res = await call(
      "external",
      undefined,
      { action: "stop", taskId: 1, mode: "stop" },
      (id) => {
        seen.push(id);
        return 1;
      },
    );
    expect(seen).toEqual([]); // 停止不动收件人指针 / 暂存附件
    expect(res.ok).toBe(false); // 这条没有可取消的回合
    if (res.ok) return;
    expect(res.error.message).toContain("没有在跑的回合");
  });

  it("stop 省略编号时也清理唯一那条活任务", async () => {
    const first = findRecipientTask("owner-1", 1)!;
    first.status = "interrupted";
    const seen: Array<number | "all" | undefined> = [];
    const res = await call("external", undefined, { action: "stop" }, (id) => {
      seen.push(id);
      return 1;
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(seen).toEqual([2]);
    expect(res.data).toMatchObject({ text: expect.stringContaining("清理 1 个") });
  });

  it("show/list 输出 sessionId，空会话不输出该字段", async () => {
    const show = await call("external", undefined, { action: "show", taskId: 1 });
    expect(show.ok).toBe(true);
    if (!show.ok) return;
    expect((show.data as { task: { sessionId?: string } }).task.sessionId).toBe("sess-api-1");
    const list = await call("external", undefined, { action: "list" });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const tasks = (list.data as { tasks: Array<{ taskId: number; sessionId?: string }> }).tasks;
    expect(tasks.find((t) => t.taskId === 1)?.sessionId).toBe("sess-api-1");
    expect(tasks.find((t) => t.taskId === 2)?.sessionId).toBeUndefined();
  });

  it("show --full 返回完整 lastOutput", async () => {
    const task = findRecipientTask("owner-1", 1)!;
    task.lastOutput = "x".repeat(2500);
    const normal = await call("external", undefined, { action: "show", taskId: 1 });
    expect(normal.ok).toBe(true);
    if (!normal.ok) return;
    expect((normal.data as { task: { lastOutput: string } }).task.lastOutput).toHaveLength(2001);
    const full = await call("external", undefined, { action: "show", taskId: 1, full: true });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect((full.data as { task: { lastOutput: string } }).task.lastOutput).toHaveLength(2500);
  });

  it("worker 不能给自己发消息，也不能冒用别的任务编号", async () => {
    const self = await call("worker", 1, { action: "reply", taskId: 1, text: "self" });
    expect(self.ok).toBe(false);
    if (self.ok) return;
    expect(self.error.code).toBe("self_message_forbidden");

    const spoof = await call("worker", 1, {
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
