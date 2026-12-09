import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ saveState: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return { ...actual, saveState: m.saveState };
});

import { ILinkError, type ServerState } from "@wemind/wechat-ilink-core";

import { recoverInvalidCursor } from "./poller.js";

const state = (buf: string): ServerState => ({
  updatesBuf: buf,
  contextTokens: {},
  lastMessageId: "0",
  seenMessageIds: [],
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("recoverInvalidCursor", () => {
  it("游标无效(-1) → 清空游标并落盘（原样重试只会一直 -1）", () => {
    const s = state("ChEIkgEQ/+CktqQ0GOrNnvGdNBI6");
    expect(recoverInvalidCursor(s, new ILinkError("getUpdates", -1))).toBe(true);
    expect(s.updatesBuf).toBe("");
    expect(m.saveState).toHaveBeenCalledTimes(1);
    expect(m.saveState).toHaveBeenCalledWith(s);
  });

  it("普通网络错误 → 不归它管，交给调用方的退避重试", () => {
    const s = state("buf");
    expect(recoverInvalidCursor(s, new Error("fetch failed"))).toBe(false);
    expect(s.updatesBuf).toBe("buf");
    expect(m.saveState).not.toHaveBeenCalled();
  });

  it("会话鉴权失败(-14) → 不归它管（有独立的冷却逻辑）", () => {
    const s = state("buf");
    expect(recoverInvalidCursor(s, new ILinkError("getUpdates", -14, "session timeout"))).toBe(
      false,
    );
    expect(s.updatesBuf).toBe("buf");
    expect(m.saveState).not.toHaveBeenCalled();
  });
});
