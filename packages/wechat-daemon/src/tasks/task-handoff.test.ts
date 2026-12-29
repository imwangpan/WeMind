import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../history/recorder.js", () => ({
  beginTurn: () => ({ event: () => {}, finalize: () => {} }),
}));
vi.mock("./worker-pool.js", () => ({
  acquire: vi.fn(),
  release: vi.fn(),
  drop: vi.fn(),
  killAll: vi.fn(),
  poolSummary: () => [],
}));

const { setAgent: setSlotAgent, resetSlotsForTest } = await import("../agents/agent-slot.js");
const {
  handoffTask,
  handoffToComputer,
  injectTask,
  listTasks,
  liveTasks,
  stopTask,
  configureTaskRuntime,
  resetTasksForTest,
} = await import("./task-manager.js");
const { ActiveTurnRegistry } = await import("../daemon/turn/active-registry.js");
const { readSessionMap, sessionKey, workerSessionMapPath } =
  await import("../sessions/session-map.js");
const { getSessionCwd } = await import("../agents/config/session-cwd.js");

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-handoff-"));
  resetTasksForTest(tmpDir);
  resetSlotsForTest();
  setSlotAgent("worker", {
    name: "codex",
    bin: process.execPath,
    args: ["--acp"],
    shell: false,
    resumeCommand: "codex resume {sessionId}",
  } as never);
  fs.writeFileSync(
    path.join(tmpDir, "brain.json"),
    JSON.stringify({
      agent: "codex",
      presets: {
        codex: {
          bin: process.execPath,
          args: ["--acp"],
          resumeCommand: "codex resume {sessionId}",
        },
      },
    }),
  );
  configureTaskRuntime({
    dir: tmpDir,
    push: () => {},
    stateSink: () => {},
    ack: () => {},
    destination: () => "不带前缀的消息发给大脑。",
    recipient: () => ({}),
    activeTurns: new ActiveTurnRegistry(),
  });
});

afterEach(() => {
  stopTask("u1", "all");
  resetTasksForTest();
  resetSlotsForTest();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("电脑 ↔ 微信任务移交", () => {
  it("handoffTask 新建 waiting 任务并写入会话映射与 cwd", () => {
    const r = handoffTask("u1", { sessionId: "sess-abc", cwd: tmpDir, summary: "做一半的活" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reused).toBe(false);
    const task = listTasks("u1").find((t) => t.id === r.taskId);
    expect(task).toMatchObject({
      status: "waiting",
      sessionId: "sess-abc",
      fromComputer: true,
      cwd: tmpDir,
    });
    const map = readSessionMap(workerSessionMapPath(tmpDir));
    expect(map[sessionKey("codex", `task-${r.taskId}@u1`)]).toBe("sess-abc");
    expect(getSessionCwd("codex", "sess-abc", tmpDir)).toBe(tmpDir);

    const busy = handoffTask("u1", { sessionId: "sess-abc" });
    expect(busy.ok).toBe(false);
    if (!busy.ok) expect(busy.code).toBe("task_busy");
  });

  it("电脑继续：转 on_computer、给出恢复命令、不再接微信消息、handoff 回来复用编号", async () => {
    const first = handoffTask("u1", { sessionId: "sess-1", cwd: tmpDir });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const id = first.taskId;

    const msg = handoffToComputer("u1", id);
    expect(msg).toContain(`电脑继续`);
    expect(msg).toContain("codex resume sess-1");
    expect(msg).toContain(tmpDir);
    const parked = listTasks("u1").find((t) => t.id === id)!;
    expect(parked.status).toBe("on_computer");
    expect(liveTasks("u1")).toHaveLength(0);

    const blocked = await injectTask("u1", "在吗", id);
    expect(blocked).toContain("已转电脑继续");
    expect(listTasks("u1").find((t) => t.id === id)?.status).toBe("on_computer");

    const back = handoffTask("u1", { sessionId: "sess-1" });
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.reused).toBe(true);
    expect(back.taskId).toBe(id);
    expect(listTasks("u1").find((t) => t.id === id)?.status).toBe("waiting");
  });

  it("结束全部任务也清掉待电脑继续记录", () => {
    const a = handoffTask("u1", { sessionId: "sess-a" });
    const b = handoffTask("u1", { sessionId: "sess-b" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    handoffToComputer("u1", a.taskId);
    handoffToComputer("u1", b.taskId);
    const text = stopTask("u1", "all", undefined, {}, "end");
    expect(text).toContain("待电脑继续");
    expect(listTasks("u1")).toHaveLength(0);
  });

  it("会话 ID 为空或非法被拒绝", () => {
    expect(handoffTask("u1", { sessionId: "  " }).ok).toBe(false);
    expect(handoffTask("u1", { sessionId: "bad id" }).ok).toBe(false);
    expect(listTasks("u1")).toHaveLength(0);
  });
});
