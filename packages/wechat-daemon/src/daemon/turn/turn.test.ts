import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountData } from "@wemind/wechat-ilink-core";

import { handleMessage, type TurnState } from "./turn.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";

const m = vi.hoisted(() => ({
  askBrain: vi.fn(async () => "answer"),
  setTyping: vi.fn(async () => {}),
  readWechatSettings: vi.fn(() => ({ settings: { replyStyle: "plain" }, problem: "" })),
  sendReplyMedia: vi.fn(async () => ({ text: "answer", mediaCount: 0 })),
  prepareInboundMedia: vi.fn(async () => ({
    images: [],
    notes: [],
    failures: [],
    imageCount: 0,
    otherCount: 0,
  })),
  planImageTurn: vi.fn(() => ({ kind: "ok" })),
}));

vi.mock("../../acp/acp-brain.js", () => ({
  askBrain: m.askBrain,
  supportsImages: () => true,
  heartbeatMs: () => 15_000,
}));
vi.mock("../../agents/agent-slot.js", () => ({ getAgent: () => ({ name: "brain" }) }));
vi.mock("../../agents/config/wechat-settings.js", () => ({
  readWechatSettings: m.readWechatSettings,
  replyStyleHint: () => "",
}));
vi.mock("../messaging/image-reply.js", () => ({ planImageTurn: m.planImageTurn }));
vi.mock("../messaging/inbound-media.js", () => ({
  prepareInboundMedia: m.prepareInboundMedia,
}));
vi.mock("./turn-reply.js", () => ({ setTyping: m.setTyping }));
vi.mock("./reply-media.js", () => ({ sendReplyMedia: m.sendReplyMedia }));

function fakeSends() {
  const budget = { count: 0, awaiting: false };
  return {
    budgetOf: () => budget,
    sendOrdered: vi.fn(async () => {}),
    sendItemOrdered: vi.fn(async () => {}),
    sendMdOrdered: vi.fn(async () => {}),
    holdUndelivered: vi.fn(),
    flushDeferredTaskPushes: vi.fn(),
  } as unknown as SendPipeline;
}

function run(state: TurnState, sends = fakeSends()) {
  return handleMessage(state, {} as AccountData, sends, undefined, "u1", "hi", [], "msg-1");
}

beforeEach(() => {
  vi.useFakeTimers();
  m.askBrain.mockReset().mockResolvedValue("answer");
  m.setTyping.mockReset().mockResolvedValue(undefined);
  m.readWechatSettings.mockReset().mockReturnValue({
    settings: { replyStyle: "plain" },
    problem: "",
  });
  m.sendReplyMedia.mockReset().mockResolvedValue({ text: "answer", mediaCount: 0 });
  m.prepareInboundMedia.mockReset().mockResolvedValue({
    images: [],
    notes: [],
    failures: [],
    imageCount: 0,
    otherCount: 0,
  });
  m.planImageTurn.mockReset().mockReturnValue({ kind: "ok" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("handleMessage 回合异常收尾", () => {
  it("读微信设置抛错后 activeTurn 归零、定时器全部清掉", async () => {
    m.readWechatSettings.mockImplementation(() => {
      throw new Error("settings boom");
    });
    const state: TurnState = { activeTurn: null };

    await expect(run(state)).rejects.toThrow("settings boom");

    expect(state.activeTurn).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("发回复媒体抛错后 activeTurn 归零、定时器全部清掉", async () => {
    m.sendReplyMedia.mockRejectedValueOnce(new Error("media boom"));
    const state: TurnState = { activeTurn: null };

    await expect(run(state)).rejects.toThrow("media boom");

    expect(state.activeTurn).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("最终发送抛错后 activeTurn 归零、定时器全部清掉", async () => {
    const sends = fakeSends();
    vi.mocked(sends.sendOrdered).mockRejectedValueOnce(new Error("send boom"));
    const state: TurnState = { activeTurn: null };

    await expect(run(state, sends)).rejects.toThrow("send boom");

    expect(state.activeTurn).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
