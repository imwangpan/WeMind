import { afterEach, describe, expect, it, vi } from "vitest";

import { registerDaemonCleanup, setDaemonBeforeExit, type CleanupEvent } from "./instance.js";

const PID_FILE = "C:/wemind/acct/daemon.pid";

/** 信号退出现在是「先通知、再清理」的异步链，等它跑完。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(extra: Parameters<typeof registerDaemonCleanup>[1] = {}) {
  const handlers = new Map<CleanupEvent, () => void>();
  const unlink = vi.fn();
  const killAll = vi.fn();
  const exit = vi.fn();
  registerDaemonCleanup(PID_FILE, {
    unlink,
    killAll,
    on: (event, handler) => handlers.set(event, handler),
    exit,
    ...extra,
  });
  return { handlers, unlink, killAll, exit };
}

afterEach(() => {
  setDaemonBeforeExit(null);
  vi.useRealTimers();
});

describe("daemon 退出清理", () => {
  it("注册 exit / SIGINT / SIGTERM 三个钩子", () => {
    const h = setup();
    expect([...h.handlers.keys()]).toEqual(["exit", "SIGINT", "SIGTERM"]);
  });

  it("exit：删 pid + 杀 worker 池；重复触发只清一次", () => {
    const h = setup();
    h.handlers.get("exit")!();
    expect(h.unlink).toHaveBeenCalledWith(PID_FILE);
    expect(h.killAll).toHaveBeenCalledTimes(1);

    h.handlers.get("exit")!();
    expect(h.unlink).toHaveBeenCalledTimes(1);
    expect(h.killAll).toHaveBeenCalledTimes(1);
  });

  it("SIGINT / SIGTERM：清理后以 0 退出", async () => {
    const h = setup();
    h.handlers.get("SIGINT")!();
    await flush();
    expect(h.killAll).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(0);

    h.handlers.get("SIGTERM")!();
    await flush();
    expect(h.killAll).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(1); // 同一进程只退一次
  });

  it("退出前钩子先跑完，再清理退出", async () => {
    const order: string[] = [];
    const h = setup({
      beforeExit: async () => {
        await Promise.resolve();
        order.push("hook");
      },
    });
    h.killAll.mockImplementation(() => order.push("cleanup"));
    h.exit.mockImplementation(() => order.push("exit"));
    h.handlers.get("SIGTERM")!();
    await flush();
    expect(order).toEqual(["hook", "cleanup", "exit"]);
  });

  it("钩子抛错也照常退出", async () => {
    const h = setup({
      beforeExit: () => {
        throw new Error("send failed");
      },
    });
    h.handlers.get("SIGTERM")!();
    await flush();
    expect(h.exit).toHaveBeenCalledWith(0);
  });

  it("钩子卡住时最多等 4s：不为发消息不让进程退", async () => {
    vi.useFakeTimers();
    const h = setup({ beforeExit: () => new Promise<void>(() => {}) });
    h.handlers.get("SIGTERM")!();
    await Promise.resolve();
    expect(h.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4000);
    expect(h.exit).toHaveBeenCalledWith(0);
    expect(h.killAll).toHaveBeenCalledTimes(1);
  });

  it("杀池失败不阻止退出（pid 已删，错误只记日志）", () => {
    const h = setup();
    h.killAll.mockImplementation(() => {
      throw new Error("boom");
    });
    expect(() => h.handlers.get("exit")!()).not.toThrow();
    expect(h.unlink).toHaveBeenCalledWith(PID_FILE);
  });
});
