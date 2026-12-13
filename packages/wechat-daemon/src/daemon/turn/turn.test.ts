import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountData } from "@wemind/wechat-ilink-core";

import { handleMessage, type TurnState } from "./turn.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";

const m = vi.hoisted(() => ({
  askBrain: vi.fn(async () => "answer"),
  askBrainTurn: vi.fn(async () => ({
    text: "answer",
    agent: "brain",
    sessionId: "s1",
    usage: undefined,
  })),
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
  askBrainTurn: m.askBrainTurn,
  BRAIN_ALARM_MS: 900_000,
  supportsImages: () => true,
  heartbeatMs: () => 15_000,
}));
// 记录器落到真实库会污染 DATA_DIR：单测里给一个空壳，只验证接线不报错。
vi.mock("../../history/recorder.js", () => ({
  beginTurn: () => ({ event: () => {}, finalize: () => {} }),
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
  m.askBrainTurn.mockReset().mockResolvedValue({
    text: "answer",
    agent: "brain",
    sessionId: "s1",
    usage: undefined,
  });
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

  it("跑满单轮阈值：在对话里补一条「结果还没出来，还在跑」，不打断这一轮", async () => {
    process.env.WECHAT_BRAIN_CAP_MS = "4000"; // 现读：4s 就过阈值，不必真等 15 分钟
    let finish: (v: string) => void = () => {};
    m.askBrainTurn.mockReset().mockImplementationOnce(
      () =>
        new Promise<{ text: string; agent: string; sessionId: string; usage: undefined }>((res) => {
          finish = (v) => res({ text: v, agent: "brain", sessionId: "s1", usage: undefined });
        }),
    );
    const sends = fakeSends();
    const state: TurnState = { activeTurn: null };
    const r = run(state, sends);

    await vi.advanceTimersByTimeAsync(6_000);
    const texts = vi.mocked(sends.sendOrdered).mock.calls.map((c) => String(c[2]));
    expect(texts.some((t) => t.includes("⏳ 这一轮已经跑了") && t.includes("结果还没出来"))).toBe(
      true,
    );
    // 报警之后这一轮还在继续：askBrainTurn 没被丢弃，回答照样发出去
    finish("answer");
    await expect(r).resolves.toBeTruthy();
    delete process.env.WECHAT_BRAIN_CAP_MS;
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
