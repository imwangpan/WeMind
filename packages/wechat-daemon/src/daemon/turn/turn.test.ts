import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountData } from "@wemind/wechat-ilink-core";

import { handleMessage } from "./turn.js";
import { ProgressService } from "./progress.js";
import type { DaemonContext, QueuedMsg, TurnState } from "../daemon-context.js";
import type { SendPipeline } from "../messaging/send-pipeline.js";
import type { HomeMode } from "../../agents/config/home-mode.js";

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

vi.mock("../../acp/brain-acp.js", () => ({
  askBrain: m.askBrain,
  askBrainTurn: m.askBrainTurn,
  BRAIN_ALARM_MS: 900_000,
  supportsImages: () => true,
  heartbeatMs: () => 15_000,
  brainSessionCwd: () => "/tmp",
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
vi.mock("../messaging/image-reply.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../messaging/image-reply.js")>();
  return { ...actual, planImageTurn: m.planImageTurn };
});
vi.mock("../messaging/inbound-media.js", () => ({
  prepareInboundMedia: m.prepareInboundMedia,
}));
vi.mock("./turn-reply.js", () => ({ setTyping: m.setTyping }));
vi.mock("./reply-media.js", () => ({ sendReplyMedia: m.sendReplyMedia }));

function fakeSends() {
  const budget = { count: 0 };
  return {
    budgetOf: () => budget,
    sendOrdered: vi.fn(async () => ({ ok: true })),
    sendItemOrdered: vi.fn(async () => ({ ok: true })),
    sendMdOrdered: vi.fn(async () => ({ ok: true })),
    holdUndelivered: vi.fn(),
    flushDeferredTaskPushes: vi.fn(),
  } as unknown as SendPipeline;
}

function makeCtx(
  opts: {
    homeMode?: HomeMode;
    sends?: SendPipeline;
    turn?: TurnState;
    heartbeatOverrideMs?: number;
    heartbeatDefaultMs?: number;
  } = {},
): DaemonContext {
  const sends = opts.sends ?? fakeSends();
  return {
    account: {} as AccountData,
    owner: "owner",
    sends,
    progress: new ProgressService({ budgetOf: (to) => sends.budgetOf(to), consecLimit: 10 }),
    state: { contextTokens: {} } as never,
    config: {
      consecLimit: 10,
      toolProgressItems: false,
      sendGapMs: 1500,
      mediaRecipientTtlMs: 180_000,
      mediaFlushDebounceMs: 700,
      mediaFlushDebounceMaxMs: 3_000,
      taskScanMs: 1000,
      pollIdleBeatMs: 15 * 60_000,
      heartbeatOverrideMs: opts.heartbeatOverrideMs,
      heartbeatDefaultMs: opts.heartbeatDefaultMs ?? 15_000,
    },
    homeModeAtBoot: opts.homeMode ?? "direct",
    mediaRoute: {} as never,
    turn: opts.turn ?? { active: null, warnedSettingsProblem: "" },
    typingTickets: {} as never,
    sensitiveAllow: {} as never,
    inboundMediaPruner: {} as never,
  };
}

function run(ctx: DaemonContext, text = "hi") {
  const item: QueuedMsg = {
    from: "u1",
    text,
    attachments: [],
    unsupportedTypes: [],
    messageId: "msg-1",
  };
  return handleMessage(ctx, item);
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
  delete process.env.WECHAT_BRAIN_HEARTBEAT_MS;
  vi.useRealTimers();
});

describe("handleMessage 入站附件目录", () => {
  it("把调用方传入的 homeMode 交给 prepareInboundMedia（不在回合里重读磁盘）", async () => {
    const ctx = makeCtx({ homeMode: "managed" });
    await run(ctx);
    expect(m.prepareInboundMedia).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ homeMode: "managed" }),
    );
  });
});

describe("handleMessage 回合异常收尾", () => {
  it("读微信设置抛错后 activeTurn 归零、定时器全部清掉", async () => {
    m.readWechatSettings.mockImplementation(() => {
      throw new Error("settings boom");
    });
    const ctx = makeCtx();

    await expect(run(ctx)).rejects.toThrow("settings boom");

    expect(ctx.turn.active).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("发回复媒体抛错后 activeTurn 归零、定时器全部清掉", async () => {
    const sends = fakeSends();
    vi.mocked(sends.sendOrdered).mockRejectedValueOnce(new Error("media boom"));
    const ctx = makeCtx({ sends });

    await expect(run(ctx)).rejects.toThrow("media boom");

    expect(ctx.turn.active).toBeNull();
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
    const ctx = makeCtx({ sends });
    const r = run(ctx);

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

  it("心跳间隔使用启动时快照的配置，不在回合里读 process.env", async () => {
    process.env.WECHAT_BRAIN_HEARTBEAT_MS = "9999";
    let finish: (v: {
      text: string;
      agent: string;
      sessionId: string;
      usage: undefined;
    }) => void = () => {};
    m.askBrainTurn.mockReset().mockImplementationOnce(() => new Promise((res) => (finish = res)));
    const sends = fakeSends();
    const ctx = makeCtx({ sends, heartbeatOverrideMs: 2_000 });
    const r = run(ctx);

    await vi.advanceTimersByTimeAsync(2_000);
    const texts = vi.mocked(sends.sendOrdered).mock.calls.map((c) => String(c[2]));
    expect(texts.some((t) => t.includes("还在思考/检索中"))).toBe(true);

    finish({ text: "answer", agent: "brain", sessionId: "s1", usage: undefined });
    await expect(r).resolves.toBeTruthy();
  });

  it("最终发送抛错后 activeTurn 归零、定时器全部清掉", async () => {
    const sends = fakeSends();
    vi.mocked(sends.sendOrdered).mockRejectedValueOnce(new Error("send boom"));
    const ctx = makeCtx({ sends });

    await expect(run(ctx)).rejects.toThrow("send boom");

    expect(ctx.turn.active).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
