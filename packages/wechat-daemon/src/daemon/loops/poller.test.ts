import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ saveState: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return { ...actual, saveState: m.saveState };
});

import { ILinkError, type ServerState } from "@wemind/wechat-ilink-core";

import type { QueuedMsg } from "../daemon-context.js";

import { canSteer, recoverInvalidCursor } from "./poller.js";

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
  it("游标无效(-1) → 清空游标与高水位并落盘（原样重试只会一直 -1）", () => {
    const s = state("ChEIkgEQ/+CktqQ0GOrNnvGdNBI6");
    s.lastMessageId = "1000012345678901234";
    expect(recoverInvalidCursor(s, new ILinkError("getUpdates", -1))).toBe(true);
    expect(s.updatesBuf).toBe("");
    // 高水位必须一起清：否则服务端从空游标重放的历史会被 `message_id > lastMessageId` 整批筛掉。
    expect(s.lastMessageId).toBe("");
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

const qmsg = (text: string, attachments: QueuedMsg["attachments"] = []): QueuedMsg => ({
  from: "user",
  text,
  attachments,
  unsupportedTypes: [],
  messageId: "1",
});

describe("canSteer", () => {
  it("纯文字 + 注入了 trySteer → 可以试插话", () => {
    expect(canSteer(qmsg("顺便把 README 也改掉"), true)).toBe(true);
  });

  it("没注入 trySteer → 不插话（照旧入队）", () => {
    expect(canSteer(qmsg("顺便改下"), false)).toBe(false);
  });

  it("带附件不插话：插话只能送文字，半路拆成纯文字会丢文件", () => {
    const att = [{ kind: "image" }] as unknown as QueuedMsg["attachments"];
    expect(canSteer(qmsg("看这张图", att), true)).toBe(false);
  });

  it("空正文/纯空白不插话", () => {
    expect(canSteer(qmsg("   "), true)).toBe(false);
    expect(canSteer(qmsg(""), true)).toBe(false);
  });
});
