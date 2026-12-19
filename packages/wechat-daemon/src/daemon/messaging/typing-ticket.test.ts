import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountData } from "@wemind/wechat-ilink-core";

const { getConfig } = vi.hoisted(() => ({ getConfig: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", () => ({ getConfig }));

import { TypingTicketStore } from "./typing-ticket.js";

const account = { baseUrl: "https://example.test", botToken: "token" } as AccountData;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  getConfig.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("TypingTicketStore", () => {
  it("TTL 内复用同一张票，并把账号/收件人/上下文传给 getConfig", async () => {
    getConfig.mockResolvedValue({ typing_ticket: "t1" });
    const store = new TypingTicketStore();

    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("t1");
    await expect(store.ticket(account, "u1", "ctx-2")).resolves.toBe("t1");
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(getConfig).toHaveBeenCalledWith({
      baseUrl: "https://example.test",
      token: "token",
      ilinkUserId: "u1",
      contextToken: "ctx",
    });
  });

  it("不同实例不共享缓存（每个 daemon 独立）", async () => {
    getConfig.mockResolvedValueOnce({ typing_ticket: "a" }).mockResolvedValueOnce({
      typing_ticket: "b",
    });
    const one = new TypingTicketStore();
    const two = new TypingTicketStore();

    await expect(one.ticket(account, "u1", "ctx")).resolves.toBe("a");
    await expect(two.ticket(account, "u1", "ctx")).resolves.toBe("b");
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it("失败后退避重试，期间没有旧票就返回 undefined", async () => {
    getConfig.mockRejectedValueOnce(new Error("offline"));
    const store = new TypingTicketStore();

    await expect(store.ticket(account, "u1", "ctx")).resolves.toBeUndefined();
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBeUndefined();
    expect(getConfig).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4_000);
    getConfig.mockResolvedValueOnce({ typing_ticket: "new" });
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("new");
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it("响应缺失或空 typing_ticket 按失败退避，不缓存空票", async () => {
    getConfig.mockResolvedValueOnce({});
    const store = new TypingTicketStore();

    await expect(store.ticket(account, "u1", "ctx")).resolves.toBeUndefined();
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBeUndefined();
    expect(getConfig).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(4_000);
    getConfig.mockResolvedValueOnce({ typing_ticket: "new" });
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("new");
    expect(getConfig).toHaveBeenCalledTimes(2);
  });

  it("刷新拿到空票时保留旧票并继续退避", async () => {
    getConfig.mockResolvedValueOnce({ typing_ticket: "old" });
    const store = new TypingTicketStore();
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("old");

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    getConfig.mockResolvedValueOnce({ typing_ticket: "" });
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("old");
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("old");
    expect(getConfig).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(4_000);
    getConfig.mockResolvedValueOnce({ typing_ticket: "new" });
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("new");
    expect(getConfig).toHaveBeenCalledTimes(3);
  });

  it("并发刷新合并为一次请求，失败时保留旧票且不互相覆写", async () => {
    getConfig.mockResolvedValueOnce({ typing_ticket: "old" });
    const store = new TypingTicketStore();
    await expect(store.ticket(account, "u1", "ctx")).resolves.toBe("old");

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    let reject!: (error: Error) => void;
    getConfig.mockImplementationOnce(
      () =>
        new Promise<{ typing_ticket?: string }>((_, rej) => {
          reject = rej;
        }),
    );
    const first = store.ticket(account, "u1", "ctx-a");
    const second = store.ticket(account, "u1", "ctx-b");
    await Promise.resolve();
    expect(getConfig).toHaveBeenCalledTimes(2);

    reject(new Error("offline"));
    await expect(first).resolves.toBe("old");
    await expect(second).resolves.toBe("old");
    await expect(store.ticket(account, "u1", "ctx-c")).resolves.toBe("old");
    expect(getConfig).toHaveBeenCalledTimes(2);
  });
});
