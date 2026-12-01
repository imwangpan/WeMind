import { describe, expect, it, vi } from "vitest";

import { registerDaemonCleanup, type CleanupEvent } from "./instance.js";

const PID_FILE = "C:/wemind/acct/daemon.pid";

function setup() {
  const handlers = new Map<CleanupEvent, () => void>();
  const unlink = vi.fn();
  const killAll = vi.fn();
  const exit = vi.fn();
  registerDaemonCleanup(PID_FILE, {
    unlink,
    killAll,
    on: (event, handler) => handlers.set(event, handler),
    exit,
  });
  return { handlers, unlink, killAll, exit };
}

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

  it("SIGINT / SIGTERM：清理后以 0 退出", () => {
    const h = setup();
    h.handlers.get("SIGINT")!();
    expect(h.killAll).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledWith(0);

    h.handlers.get("SIGTERM")!();
    expect(h.killAll).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(2);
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
