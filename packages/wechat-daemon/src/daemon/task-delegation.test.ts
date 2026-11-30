import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dispatchTask: vi.fn(),
  beginTask: vi.fn(),
  cancelPendingTask: vi.fn(),
  findRecipientTask: vi.fn(),
}));

vi.mock("../tasks/task-manager.js", () => ({
  dispatchTask: (...args: unknown[]) => mocks.dispatchTask(...args),
  beginTask: (...args: unknown[]) => mocks.beginTask(...args),
  cancelPendingTask: (...args: unknown[]) => mocks.cancelPendingTask(...args),
  findRecipientTask: (...args: unknown[]) => mocks.findRecipientTask(...args),
  taskSummary: (text: string, max = 40) => (text.length > max ? `${text.slice(0, max)}…` : text),
}));

const { TaskDelegation } = await import("./task-delegation.js");

let notify: any;
let resumeBrain: any;
let now: number;

function make(): InstanceType<typeof TaskDelegation> {
  return new TaskDelegation({
    notify: (to, text) => notify(to, text),
    resumeBrain: (to, prompt) => resumeBrain(to, prompt),
    now: () => now,
    windowMs: 10_000,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000_000;
  notify = vi.fn(async () => {});
  resumeBrain = vi.fn();
  mocks.dispatchTask.mockReset();
  mocks.beginTask.mockReset();
  mocks.cancelPendingTask.mockReset();
  mocks.findRecipientTask.mockReset();
  mocks.dispatchTask.mockImplementation((_to, _instruction, opts: any) => {
    opts.onTaskId?.(1);
    return "⏳ 已安排后台任务 #1";
  });
  mocks.findRecipientTask.mockReturnValue({ status: "pending", rejectUntil: now + 10_000 });
  mocks.beginTask.mockReturnValue(true);
  mocks.cancelPendingTask.mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TaskDelegation", () => {
  it("派发后进入 pending，发通知，窗口结束自动 beginTask", async () => {
    const d = make();
    const r = await d.dispatch("u1", { instruction: "整理报告", context: "周报背景" });

    expect(r).toEqual({ ok: true, taskId: 1, text: expect.stringContaining("#1") });
    expect(mocks.dispatchTask).toHaveBeenCalledWith(
      "u1",
      "整理报告",
      expect.objectContaining({ context: "周报背景", origin: "brain", graceMs: 10_000 }),
    );
    expect(notify).toHaveBeenCalledWith("u1", expect.stringContaining("10 秒内回复「拒绝」"));
    expect(d.pendingTaskId("u1")).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.beginTask).toHaveBeenCalledWith(1);
    expect(d.pendingTaskId("u1")).toBeUndefined();
  });

  it("新派发先把上一个 pending 提交启动，只保留一个窗口", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "任务甲" });
    mocks.dispatchTask.mockImplementationOnce((_to, _instruction, opts: any) => {
      opts.onTaskId?.(2);
      return "⏳ 已安排后台任务 #2";
    });
    await d.dispatch("u1", { instruction: "任务乙" });

    expect(mocks.beginTask).toHaveBeenCalledWith(1);
    expect(d.pendingTaskId("u1")).toBe(2);
  });

  it("拒绝 pending：取消任务、回执、让 brain 继续", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "整理报告" });
    const r = await d.rejectLatest("u1");

    expect(r).toEqual({ handled: true, text: expect.stringContaining("已取消后台任务 #1") });
    expect(mocks.cancelPendingTask).toHaveBeenCalledWith(1);
    expect(resumeBrain).toHaveBeenCalledWith("u1", expect.stringContaining("整理报告"));
    expect(d.pendingTaskId("u1")).toBeUndefined();
  });

  it("拒绝时任务已被别处停掉：不谎报已取消，也不恢复 brain", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "整理报告" });
    mocks.cancelPendingTask.mockReturnValueOnce(false);

    const r = await d.rejectLatest("u1");
    expect(r).toEqual({ handled: true, text: expect.stringContaining("已经开始跑了") });
    expect(resumeBrain).not.toHaveBeenCalled();
  });

  it("窗口过后再拒绝：只提示已经开始跑了，不取消", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "整理报告" });
    await vi.advanceTimersByTimeAsync(10_000);
    mocks.findRecipientTask.mockReturnValue({ status: "running", rejectUntil: undefined });

    const r = await d.rejectLatest("u1");
    expect(r).toEqual({ handled: true, text: expect.stringContaining("已经开始跑了") });
    expect(mocks.cancelPendingTask).not.toHaveBeenCalled();
    expect(resumeBrain).not.toHaveBeenCalled();
  });

  it("没有 pending 也没有 recent 时返回 handled:false", async () => {
    const d = make();
    expect(await d.rejectLatest("u1")).toEqual({ handled: false, text: "" });
  });

  it("通知失败时取消 pending 并返回失败", async () => {
    notify.mockRejectedValueOnce(new Error("send failed"));
    const d = make();
    const r = await d.dispatch("u1", { instruction: "整理报告" });

    expect(r.ok).toBe(false);
    expect(mocks.cancelPendingTask).toHaveBeenCalledWith(1);
    expect(d.pendingTaskId("u1")).toBeUndefined();
  });
});

describe("isDelegationAckOnly", () => {
  it("吞掉纯派发确认", async () => {
    const { isDelegationAckOnly } = await import("./task-delegation.js");
    expect(isDelegationAckOnly("已经交给后台去写了，等它写完你这边会直接收到全文。")).toBe(true);
    expect(isDelegationAckOnly("好，已安排给后台任务处理。")).toBe(true);
  });

  it("不吞带问句、长文或无关内容", async () => {
    const { isDelegationAckOnly } = await import("./task-delegation.js");
    expect(isDelegationAckOnly("已经交给后台了，你希望它重点写哪部分？")).toBe(false);
    expect(isDelegationAckOnly("后台任务是什么？")).toBe(false);
    expect(isDelegationAckOnly("普通回复，不涉及派发。")).toBe(false);
  });
});
