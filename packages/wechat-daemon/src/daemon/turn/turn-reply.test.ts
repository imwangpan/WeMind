import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ sendMessage: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return { ...actual, sendMessage: m.sendMessage };
});

import { ILinkError, MessageState, type AccountData } from "@wemind/wechat-ilink-core";

import { reply } from "./turn-reply.js";

const account: AccountData = {
  botToken: "bot-token",
  botId: "bot1",
  userId: "owner",
  baseUrl: "https://example.invalid",
  savedAt: 1,
};

const sentTokens = () => m.sendMessage.mock.calls.map((c) => c[0].body.msg.context_token);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("reply 对 ret=-2 的处理", () => {
  it("成功 → 只发一次，带上调用方的 context_token", async () => {
    m.sendMessage.mockResolvedValue({ message_id: "1" });
    await reply(account, "u1", "ctx-1", "hi");
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
    expect(sentTokens()).toEqual(["ctx-1"]);
    expect(m.sendMessage.mock.calls[0][0].body.msg.message_state).toBe(MessageState.FINISH);
  });

  it("没有更新的 token 可换 → 不重试，直接把 -2 抛给上层", async () => {
    // 实测：-2 是「连续发送超限」或「token 认不出」，超限等时间不恢复，
    // 用同一个 token 原地重试必然再被拒一次，所以这里只允许发一次。
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -2, "prepare failed"));
    await expect(reply(account, "u1", "ctx-1", "hi")).rejects.toMatchObject({ code: -2 });
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("fallbackToken 与当前 token 相同 → 也不重试", async () => {
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -2, "prepare failed"));
    await expect(
      reply(account, "u1", "ctx-1", "hi", MessageState.FINISH, "ctx-1"),
    ).rejects.toMatchObject({ code: -2 });
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("有更新的 token → 换它重试一次", async () => {
    m.sendMessage
      .mockRejectedValueOnce(new ILinkError("sendMessage", -2, "prepare failed"))
      .mockResolvedValueOnce({ message_id: "2" });
    await reply(account, "u1", "ctx-old", "hi", MessageState.FINISH, "ctx-new");
    expect(sentTokens()).toEqual(["ctx-old", "ctx-new"]);
  });

  it("换了 token 仍是 -2 → 抛出，不无限重试", async () => {
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -2, "prepare failed"));
    await expect(
      reply(account, "u1", "ctx-old", "hi", MessageState.FINISH, "ctx-new"),
    ).rejects.toMatchObject({ code: -2 });
    expect(m.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("发出去的是清洗后的微信安全 Markdown", async () => {
    m.sendMessage.mockResolvedValue({ message_id: "3" });
    await reply(account, "u1", "ctx-1", "- 项\n  续行 `x`\n  再 <tag>");
    const text = m.sendMessage.mock.calls[0][0].body.msg.item_list[0].text_item.text;
    expect(text).toBe("- 项 续行 `x` 再 ＜tag>");
  });

  it("会话鉴权失败(-14) 不在这里重试（交给 handleSendError 冷却账号）", async () => {
    m.sendMessage.mockRejectedValue(new ILinkError("sendMessage", -14, "session timeout"));
    await expect(reply(account, "u1", "ctx-1", "hi")).rejects.toMatchObject({ code: -14 });
    expect(m.sendMessage).toHaveBeenCalledTimes(1);
  });
});
