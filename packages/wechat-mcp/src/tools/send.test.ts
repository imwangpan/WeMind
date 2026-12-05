import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const m = vi.hoisted(() => ({
  loadAccount: vi.fn(),
  loadState: vi.fn(),
  isSessionPaused: vi.fn(),
  sendMessage: vi.fn(),
}));
vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return {
    ...actual,
    loadAccount: m.loadAccount,
    loadState: m.loadState,
    isSessionPaused: m.isSessionPaused,
    sendMessage: m.sendMessage,
  };
});

import { ILinkError } from "@wemind/wechat-ilink-core";

import { sendTextMessage } from "./send.js";

const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);

beforeEach(() => {
  vi.clearAllMocks();
  m.loadAccount.mockReturnValue({
    botToken: "tok",
    botId: "bot1",
    userId: "owner",
    baseUrl: "https://x",
    savedAt: 1,
  });
  m.loadState.mockReturnValue({
    updatesBuf: "",
    contextTokens: { "bot1:u1": "ctx-1" },
    lastMessageId: 0,
  });
  m.isSessionPaused.mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sendTextMessage", () => {
  it("没有会话记录 → 拒绝（iLink 不能主动发起对话）", async () => {
    await expect(sendTextMessage({ to: "nobody", text: "hi" })).rejects.toThrow(/没有会话记录/);
    expect(m.sendMessage).not.toHaveBeenCalled();
  });

  it("正常发送 → sent，且带上该用户的 context_token", async () => {
    m.sendMessage.mockResolvedValue(undefined);
    const r = await sendTextMessage({ to: "u1", text: "hi" });
    expect(parse(r).status).toBe("sent");
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
    const req = m.sendMessage.mock.calls[0][0];
    expect(req.body.msg.context_token).toBe("ctx-1");
  });

  it("ret=-2 且 state 里 token 没更新 → 不原地退避，直接给可操作错误", async () => {
    // 实测：-2 = 连续发送超限或 token 认不出；超限等 5 分钟仍拒，原地重试只会再白撞一次。
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -2, "prepare failed"));
    await expect(sendTextMessage({ to: "u1", text: "hi" })).rejects.toThrow(
      /发送被服务端拒绝（ret=-2/,
    );
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("ret=-2 但 state 里已有更新的 token → 换新 token 重试一次", async () => {
    m.loadState
      .mockReturnValueOnce({
        updatesBuf: "",
        contextTokens: { "bot1:u1": "ctx-1" },
        lastMessageId: 0,
      })
      .mockReturnValueOnce({
        updatesBuf: "",
        contextTokens: { "bot1:u1": "ctx-2" },
        lastMessageId: 0,
      });
    m.sendMessage
      .mockRejectedValueOnce(new ILinkError("sendMessage", -2, "prepare failed"))
      .mockResolvedValueOnce(undefined);
    const r = await sendTextMessage({ to: "u1", text: "hi" });
    expect(parse(r).status).toBe("sent");
    expect(m.sendMessage.mock.calls.map((c) => c[0].body.msg.context_token)).toEqual([
      "ctx-1",
      "ctx-2",
    ]);
  });

  it("state=generating 用于进度消息，默认 finish 用于最终答复", async () => {
    m.sendMessage.mockResolvedValue(undefined);
    await sendTextMessage({ to: "u1", text: "progress", state: "generating" });
    expect(m.sendMessage.mock.calls[0][0].body.msg.message_state).toBe(1);
    await sendTextMessage({ to: "u1", text: "final" });
    expect(m.sendMessage.mock.calls[1][0].body.msg.message_state).toBe(2);
  });

  it("非 -2 错误直接抛出（鉴权/传输问题不重试）", async () => {
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -1, "bad"));
    await expect(sendTextMessage({ to: "u1", text: "hi" })).rejects.toThrow(/bad/);
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  });
});
