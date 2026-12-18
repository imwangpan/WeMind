import { beforeEach, describe, expect, it, vi } from "vitest";

const PID_FILE = "C:/wemind/acct/daemon.pid";

const mocks = vi.hoisted(() => ({
  order: [] as string[],
  handlers: new Map<string, () => void>(),
  unlink: vi.fn(),
  killAll: vi.fn(),
  exit: vi.fn(),
  registerDeps: undefined as
    | {
        pidFile: string;
        beforeExit?: () => Promise<void> | void;
      }
    | undefined,
  initError: new Error("boot init failed"),
}));

vi.mock("./instance.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./instance.js")>();
  return {
    ...actual,
    prepareBoot: vi.fn(async () => {
      mocks.order.push("prepareBoot");
      return {
        account: {} as never,
        owner: "owner",
        pidFile: PID_FILE,
      };
    }),
    registerDaemonCleanup: vi.fn(
      (pidFile: string, deps: Parameters<typeof actual.registerDaemonCleanup>[1] = {}) => {
        mocks.order.push("registerDaemonCleanup");
        mocks.registerDeps = { pidFile, beforeExit: deps.beforeExit };
        return actual.registerDaemonCleanup(pidFile, {
          ...deps,
          unlink: mocks.unlink,
          killAll: mocks.killAll,
          on: (event, handler) => {
            mocks.handlers.set(event, handler);
          },
          exit: mocks.exit,
        });
      },
    ),
  };
});

vi.mock("../../agents/config/home-mode.js", () => ({
  readHomeMode: () => {
    mocks.order.push("readHomeMode");
    throw mocks.initError;
  },
  clearReloadPending: vi.fn(),
  readReloadMarker: vi.fn(),
}));

import { runDaemon } from "./index.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  mocks.order.length = 0;
  mocks.handlers.clear();
  mocks.unlink.mockClear();
  mocks.killAll.mockClear();
  mocks.exit.mockClear();
  mocks.registerDeps = undefined;
});

describe("runDaemon 启动清理注册", () => {
  it("prepareBoot 后立即注册；初始化失败仍清理，未赋值通知钩子时早信号安全跳过", async () => {
    await expect(runDaemon()).rejects.toThrow("boot init failed");

    // 注册必须发生在后续任何启动初始化之前，而不是等配置/队列都就绪。
    expect(mocks.order.slice(0, 3)).toEqual([
      "prepareBoot",
      "registerDaemonCleanup",
      "readHomeMode",
    ]);
    expect(mocks.registerDeps?.pidFile).toBe(PID_FILE);

    // 通知钩子尚未赋值：直接调用应安全返回 undefined。
    expect(() => mocks.registerDeps?.beforeExit?.()).not.toThrow();
    expect(mocks.registerDeps?.beforeExit?.()).toBeUndefined();

    // 初始化失败后收到退出信号：仍要删 pid、收 worker 池并退出。
    mocks.handlers.get("SIGTERM")!();
    await flush();
    expect(mocks.unlink).toHaveBeenCalledWith(PID_FILE);
    expect(mocks.killAll).toHaveBeenCalledTimes(1);
    expect(mocks.exit).toHaveBeenCalledWith(0);
  });

  it("初始化失败后 exit 钩子同样清理 pid 与 worker 池", async () => {
    await expect(runDaemon()).rejects.toThrow("boot init failed");

    mocks.handlers.get("exit")!();
    expect(mocks.unlink).toHaveBeenCalledWith(PID_FILE);
    expect(mocks.killAll).toHaveBeenCalledTimes(1);
    expect(mocks.exit).not.toHaveBeenCalled();
  });
});
