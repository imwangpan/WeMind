import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ saveState: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return { ...actual, saveState: m.saveState };
});

import { ILinkError, type ServerState } from "@wemind/wechat-ilink-core";

import { describePollResp, noteSuggestedTimeout, recoverInvalidCursor } from "./poller.js";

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

describe("服务端建议的长轮询超时", () => {
  it("首次出现 → 记一行，并返回新值", () => {
    const lines: string[] = [];
    expect(noteSuggestedTimeout(undefined, 30_000, (l) => lines.push(l))).toBe(30_000);
    expect(lines).toEqual([
      "longpolling_timeout_ms=30000（服务端建议值，仅记录；目前仍按 25000ms 等）",
    ]);
  });

  it("值没变 → 不重复记", () => {
    const lines: string[] = [];
    expect(noteSuggestedTimeout(30_000, 30_000, (l) => lines.push(l))).toBe(30_000);
    expect(lines).toEqual([]);
  });

  it("值变了 → 记新值", () => {
    const lines: string[] = [];
    expect(noteSuggestedTimeout(30_000, 15_000, (l) => lines.push(l))).toBe(15_000);
    expect(lines[0]).toContain("longpolling_timeout_ms=15000");
  });

  it("服务端没给（缺字段）→ 保留上次的值，不记日志", () => {
    const lines: string[] = [];
    expect(noteSuggestedTimeout(30_000, undefined, (l) => lines.push(l))).toBe(30_000);
    expect(lines).toEqual([]);
  });
});

describe("首个响应的字段清单", () => {
  it("列出键名与值，消息只记条数，不写正文", () => {
    const line = describePollResp({
      ret: 0,
      get_updates_buf: "buf-1",
      msgs: [{ message_id: "1", item_list: [{ text_item: { text: "私密内容" } }] }],
    });
    expect(line).toContain("keys=[get_updates_buf,ret]");
    expect(line).toContain('"ret":0');
    expect(line).toContain("msgs=1");
    expect(line).not.toContain("私密内容");
  });

  it("没有 msgs 字段时记 0 条", () => {
    expect(describePollResp({ ret: 0 })).toContain("msgs=0");
  });
});
