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
  taskHints: (task: { id: number }) =>
    `回这条任务发「#${task.id} 正文」，想连续发消息先发「#${task.id}」设为收件人，结束发「结束任务 ${task.id}」。`,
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
  mocks.findRecipientTask.mockReturnValue({ id: 1, status: "pending", rejectUntil: now + 10_000 });
  mocks.beginTask.mockReturnValue(true);
  mocks.cancelPendingTask.mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TaskDelegation", () => {
  it("派发后进入 pending，不发通知；最终回复后窗口结束自动 beginTask", async () => {
    const d = make();
    const r = await d.dispatch("u1", { instruction: "整理报告", context: "周报背景" });

    expect(r).toEqual({ ok: true, taskId: 1, text: expect.stringContaining("#1") });
    expect(r.text).toContain("设为收件人");
    expect(r.text).toContain("结束任务 1");
    expect(mocks.dispatchTask).toHaveBeenCalledWith(
      "u1",
      "整理报告",
      expect.objectContaining({ context: "周报背景", origin: "brain", graceMs: 1 }),
    );
    expect(notify).not.toHaveBeenCalled();
    expect(d.pendingTaskId("u1")).toBe(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.beginTask).not.toHaveBeenCalled();
    expect(d.armAfterReply("u1")).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.beginTask).toHaveBeenCalledWith(1);
    expect(d.pendingTaskId("u1")).toBeUndefined();
  });

  it("同一回合连续派发：两条都保持 pending，最终回复后各自计时", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "任务甲" });
    mocks.dispatchTask.mockImplementationOnce((_to, _instruction, opts: any) => {
      opts.onTaskId?.(2);
      return "⏳ 已安排后台任务 #2";
    });
    await d.dispatch("u1", { instruction: "任务乙" });

    expect(mocks.beginTask).not.toHaveBeenCalled();
    expect(d.pendingTaskId("u1")).toBe(2);
    expect(d.pendingText("u1")).toContain("#1");
    expect(d.pendingText("u1")).toContain("#2");

    d.armAfterReply("u1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.beginTask).toHaveBeenCalledWith(1);
    expect(mocks.beginTask).toHaveBeenCalledWith(2);
  });

  it("拒绝只取消最后一个 pending，之前的任务仍保留窗口", async () => {
    const d = make();
    await d.dispatch("u1", { instruction: "任务甲" });
    mocks.dispatchTask.mockImplementationOnce((_to, _instruction, opts: any) => {
      opts.onTaskId?.(2);
      return "⏳ 已安排后台任务 #2";
    });
    await d.dispatch("u1", { instruction: "任务乙" });

    const r = await d.rejectLatest("u1");
    expect(r).toEqual({ handled: true, text: expect.stringContaining("已取消后台任务 #2") });
    expect(mocks.cancelPendingTask).toHaveBeenCalledWith(2);
    expect(d.pendingTaskId("u1")).toBe(1);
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
    d.armAfterReply("u1");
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
});
