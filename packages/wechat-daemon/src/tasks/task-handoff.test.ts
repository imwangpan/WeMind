import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { acquire, release, drop, killAll } = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(),
  drop: vi.fn(),
  killAll: vi.fn(),
}));
vi.mock("../history/recorder.js", () => ({
  beginTurn: () => ({ event: () => {}, finalize: () => {} }),
}));
vi.mock("./worker-pool.js", () => ({
  acquire: (...a: unknown[]) => acquire(...a),
  release: (...a: unknown[]) => release(...a),
  drop: (...a: unknown[]) => drop(...a),
  killAll: () => killAll(),
  poolSummary: () => [],
}));

const { setAgent: setSlotAgent, resetSlotsForTest } = await import("../agents/agent-slot.js");
const {
  dispatchTask,
  handoffTask,
  handoffToComputer,
  initTasks,
  injectTask,
  listTasks,
  liveTasks,
  restoreTask,
  stopTask,
  configureTaskRuntime,
  resetTasksForTest,
} = await import("./task-manager.js");
const { ActiveTurnRegistry } = await import("../daemon/turn/active-registry.js");
const { TurnStoppedError } = await import("../acp/protocol/acp-connection.js");
const { readSessionMap, sessionKey, workerSessionMapPath } =
  await import("../sessions/session-map.js");
const { getSessionCwd } = await import("../agents/config/session-cwd.js");

let tmpDir = "";
let conns: Array<ReturnType<typeof fakeConn>> = [];

function deferred<T = string>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeConn(sid: string | undefined) {
  return {
    id: `fake-${Math.random().toString(36).slice(2, 6)}`,
    agent: { name: "codex" },
    sessions: [] as string[],
    cwd: undefined as string | undefined,
    alive: true,
    ask: vi.fn(),
    usage: undefined as { used: number; size: number; at: number } | undefined,
    usageOf: () => undefined,
    sessionIdOf: () => sid,
    setCwd: (_c: string | undefined) => {},
    effectiveCwd: () => tmpDir,
    dropSession: (_k: string) => {},
    detachSession: vi.fn(),
    restoreSession: vi.fn(async (_key: string, sessionId: string) => sessionId),
    steer: vi.fn(async () => "unsupported"),
    cancelTurn: vi.fn(() => true),
    isAlive: () => true,
    pid: () => 1234,
  };
}

function startRunningTask(sid: string | undefined, instruction = "干活") {
  const turn = deferred<string>();
  const conn = fakeConn(sid);
  conn.ask.mockReturnValueOnce(turn.promise);
  conns.push(conn);
  acquire.mockImplementationOnce(async () => ({ ok: true, conn }));
  dispatchTask("u1", instruction);
  return { conn, turn };
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-handoff-"));
  resetTasksForTest(tmpDir);
  resetSlotsForTest();
  conns = [];
  acquire.mockReset();
  release.mockReset();
  drop.mockReset();
  killAll.mockReset();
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

afterEach(async () => {
  for (const t of listTasks("u1")) stopTask("u1", t.id);
  await new Promise((r) => setTimeout(r, 0));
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
      turns: 0,
    });
    expect(task?.startedAt).toBeGreaterThan(0);
    expect(task?.lastOutput).toContain("已从电脑端交给 WeMind");
    expect(task?.lastOutput).toContain("做一半的活");
    const map = readSessionMap(workerSessionMapPath(tmpDir));
    expect(map[sessionKey("codex", `task-${r.taskId}@u1`)]).toBe("sess-abc");
    expect(getSessionCwd("codex", "sess-abc", tmpDir)).toBe(tmpDir);

    // 同会话再次移交（仍是「等你回复」）原地复用并覆盖摘要/最近结果，不新建任务。
    const again = handoffTask("u1", { sessionId: "sess-abc", summary: "电脑端又改了一点" });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.reused).toBe(true);
    expect(again.taskId).toBe(r.taskId);
    const updated = listTasks("u1").find((t) => t.id === r.taskId);
    expect(updated?.summary).toBe("电脑端又改了一点");
    expect(updated?.lastOutput).toContain("电脑端又改了一点");
    expect(updated?.turns).toBe(0);
    expect(updated?.usage).toBeUndefined();
    expect(updated?.startedAt).toBe(task?.startedAt);
  });

  it("同会话正在运行或待开始时拒绝移交", async () => {
    const { conn, turn } = startRunningTask("sess-running");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const busy = handoffTask("u1", { sessionId: "sess-running" });
    expect(busy.ok).toBe(false);
    if (!busy.ok) {
      expect(busy.code).toBe("task_busy");
      expect(busy.text).toContain("运行中");
    }
    turn.reject(new TurnStoppedError("（测试）"));
    await new Promise((r) => setTimeout(r, 0));
  });

  it("电脑继续：转 on_computer、给出恢复命令、不再接微信消息、handoff 回来复用编号", async () => {
    const first = handoffTask("u1", { sessionId: "sess-1", cwd: tmpDir });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const id = first.taskId;

    const msg = await handoffToComputer("u1", id);
    expect(msg).toContain(`电脑继续`);
    expect(msg).toContain("codex resume sess-1");
    expect(msg).toContain(tmpDir);
    const parked = listTasks("u1").find((t) => t.id === id)!;
    expect(parked.status).toBe("on_computer");
    expect(liveTasks("u1")).toHaveLength(0);

    const blocked = await injectTask("u1", "在吗", id);
    expect(blocked).toContain("已转电脑继续");
    expect(listTasks("u1").find((t) => t.id === id)?.status).toBe("on_computer");

    const back = handoffTask("u1", { sessionId: "sess-1", summary: "电脑端改好了" });
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.reused).toBe(true);
    expect(back.taskId).toBe(id);
    const returned = listTasks("u1").find((t) => t.id === id);
    expect(returned?.status).toBe("waiting");
    expect(returned?.lastOutput).toContain("电脑端改好了");
    expect(returned?.startedAt).toBeGreaterThan(0);
  });

  it("结束全部任务也清掉待电脑继续记录", async () => {
    const a = handoffTask("u1", { sessionId: "sess-a" });
    const b = handoffTask("u1", { sessionId: "sess-b" });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    await handoffToComputer("u1", a.taskId);
    await handoffToComputer("u1", b.taskId);
    const text = stopTask("u1", "all", undefined, {}, "end");
    expect(text).toContain("待电脑继续");
    expect(listTasks("u1")).toHaveLength(0);
  });

  it("结束全部任务在还有运行任务时也清掉待电脑继续记录", async () => {
    const parked = handoffTask("u1", { sessionId: "sess-parked" });
    expect(parked.ok).toBe(true);
    if (!parked.ok) return;
    await handoffToComputer("u1", parked.taskId);
    const { conn, turn } = startRunningTask("sess-running");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());

    const text = stopTask("u1", "all", undefined, {}, "end");
    expect(text).toContain("待电脑继续");
    expect(listTasks("u1")).toHaveLength(0);

    turn.reject(new TurnStoppedError("（半截）"));
    await new Promise((r) => setTimeout(r, 0));
  });

  it("无会话 ID 时电脑继续不改状态、不停止当前回合", async () => {
    const { conn, turn } = startRunningTask(undefined);
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const task = listTasks("u1").find((t) => t.status === "running")!;

    const text = await handoffToComputer("u1", task.id);
    expect(text).toContain("会话 ID");
    expect(listTasks("u1").find((t) => t.id === task.id)?.status).toBe("running");
    expect(conn.cancelTurn).not.toHaveBeenCalled();
    expect(drop).not.toHaveBeenCalled();

    turn.resolve("本轮结束");
    await vi.waitFor(() =>
      expect(listTasks("u1").find((t) => t.id === task.id)?.status).toBe("waiting"),
    );
    const waitingText = await handoffToComputer("u1", task.id);
    expect(waitingText).toContain("会话 ID");
    expect(listTasks("u1").find((t) => t.id === task.id)?.status).toBe("waiting");
  });

  it("运行中的任务转电脑继续：等本轮结算并释放连接后才返回恢复命令", async () => {
    const { conn, turn } = startRunningTask("sess-run");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const task = listTasks("u1").find((t) => t.status === "running")!;

    let resolved = false;
    const pending = handoffToComputer("u1", task.id).then((r) => {
      resolved = true;
      return r;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(drop).not.toHaveBeenCalled();

    turn.reject(new TurnStoppedError("（半截）"));
    const text = await pending;
    expect(resolved).toBe(true);
    expect(text).toContain("codex resume sess-run");
    expect(drop).toHaveBeenCalled();
    const parked = listTasks("u1").find((t) => t.id === task.id);
    expect(parked?.status).toBe("on_computer");
    expect(parked?.stopping).toBeFalsy();
    expect(parked?.stoppedAt).toBeUndefined();
  });

  it("重复发电脑继续会一起等待旧 worker 结算后才返回恢复命令", async () => {
    const { conn, turn } = startRunningTask("sess-dup");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const task = listTasks("u1").find((t) => t.status === "running")!;

    const first = handoffToComputer("u1", task.id);
    await Promise.resolve();
    let secondResolved = false;
    const second = handoffToComputer("u1", task.id).then((r) => {
      secondResolved = true;
      return r;
    });
    await Promise.resolve();
    expect(secondResolved).toBe(false);

    turn.reject(new TurnStoppedError("（半截）"));
    const [a, b] = await Promise.all([first, second]);
    expect(a).toContain("codex resume sess-dup");
    expect(b).toContain("codex resume sess-dup");
  });

  it("等待期间任务被结束：不返回恢复命令、不复活记录", async () => {
    const { conn, turn } = startRunningTask("sess-deleted");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const task = listTasks("u1").find((t) => t.status === "running")!;

    const pending = handoffToComputer("u1", task.id);
    await Promise.resolve();
    const stopText = stopTask("u1", task.id);
    expect(stopText).toContain("已清掉");
    const text = await pending;
    expect(text).toContain("已经结束");
    expect(text).not.toContain("codex resume");
    expect(listTasks("u1")).toHaveLength(0);

    turn.reject(new TurnStoppedError("（半截）"));
    await new Promise((r) => setTimeout(r, 0));
  });

  it("旧 worker 不响应时等待超时，不给恢复命令且强制丢弃连接", async () => {
    const { conn, turn } = startRunningTask("sess-timeout");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalled());
    const task = listTasks("u1").find((t) => t.status === "running")!;

    vi.useFakeTimers();
    let text = "";
    try {
      const pending = handoffToComputer("u1", task.id);
      await vi.advanceTimersByTimeAsync(10_000);
      text = await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(text).toContain("还没停");
    expect(text).not.toContain("codex resume");
    expect(drop).toHaveBeenCalled();
    const parked = listTasks("u1").find((t) => t.id === task.id);
    expect(parked?.status).toBe("on_computer");
    expect(parked?.stopping).toBe(true);

    turn.reject(new TurnStoppedError("（半截）"));
    await new Promise((r) => setTimeout(r, 0));
    const again = await handoffToComputer("u1", task.id);
    expect(again).toContain("codex resume sess-timeout");
    const settled = listTasks("u1").find((t) => t.id === task.id);
    expect(settled?.stopping).toBeFalsy();
    expect(settled?.stoppedAt).toBeUndefined();
  });

  it("handoff 复用 interrupted 任务而不是新建", () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "codex",
            key: "task-1@u1",
            status: "interrupted",
            turns: 2,
            startedAt: 1,
            sessionId: "sess-int",
          },
        ],
      }),
    );
    initTasks(tmpDir);
    const r = handoffTask("u1", { sessionId: "sess-int" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.reused).toBe(true);
    expect(r.taskId).toBe(1);
    expect(listTasks("u1")).toHaveLength(1);
    expect(listTasks("u1")[0]?.status).toBe("waiting");
  });

  it("旧版本留下的等待中移交任务在启动时补上最近结果和开始时间", () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "codex",
            key: "task-1@u1",
            status: "waiting",
            turns: 0,
            startedAt: 0,
            sessionId: "sess-old",
            summary: "电脑端做到一半",
          },
        ],
      }),
    );
    initTasks(tmpDir);
    const task = listTasks("u1").find((t) => t.id === 1);
    expect(task?.startedAt).toBeGreaterThan(0);
    expect(task?.lastOutput).toContain("已从电脑端交给 WeMind");
    expect(task?.lastOutput).toContain("电脑端做到一半");
  });

  it("重启后 on_computer 任务保留状态和会话 ID", async () => {
    const first = handoffTask("u1", { sessionId: "sess-restart" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await handoffToComputer("u1", first.taskId);
    resetTasksForTest(tmpDir);
    initTasks(tmpDir);
    const task = listTasks("u1").find((t) => t.id === first.taskId);
    expect(task?.status).toBe("on_computer");
    expect(task?.sessionId).toBe("sess-restart");
  });

  it("会话 ID 为空或非法被拒绝，恶意 ID 不会拼进恢复命令", async () => {
    expect(handoffTask("u1", { sessionId: "  " }).ok).toBe(false);
    expect(handoffTask("u1", { sessionId: "bad id" }).ok).toBe(false);
    expect(handoffTask("u1", { sessionId: "sess;touch /tmp/x" }).ok).toBe(false);
    expect(handoffTask("u1", { sessionId: "--help" }).ok).toBe(false);
    expect(listTasks("u1")).toHaveLength(0);

    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "codex",
            key: "task-1@u1",
            status: "on_computer",
            turns: 1,
            startedAt: 1,
            sessionId: "bad;rm -rf /",
          },
        ],
      }),
    );
    initTasks(tmpDir);
    const text = await handoffToComputer("u1", 1);
    expect(text).toContain("特殊字符");
    expect(text).not.toContain("codex resume");
    expect(text).not.toContain("bad;rm");
  });

  it("对 on_computer 任务做恢复提示不再说「直接发消息」", async () => {
    const first = handoffTask("u1", { sessionId: "sess-hint" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await handoffToComputer("u1", first.taskId);
    const text = await restoreTask("u1", first.taskId);
    expect(text).toContain("电脑继续");
    expect(text).not.toContain("直接发消息就行");
  });
});
