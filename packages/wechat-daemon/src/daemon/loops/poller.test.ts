import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ saveState: vi.fn() }));

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return { ...actual, saveState: m.saveState };
});

import { ILinkError, type ServerState } from "@wemind/wechat-ilink-core";

import type { DaemonContext, QueuedMsg, TurnState } from "../daemon-context.js";
import { ProgressService } from "../turn/progress.js";

import { canSteer, recoverInvalidCursor, resetInboundProgress } from "./poller.js";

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

describe("resetInboundProgress", () => {
  function makeCtx(opts: { count: number; inflight?: number; pause?: "brain" | "silent" }) {
    const budget = { count: opts.count };
    const sends = {
      budgetOf: () => budget,
      inflightCount: () => opts.inflight ?? 0,
    } as unknown as DaemonContext["sends"];
    const progress = new ProgressService({ budgetOf: () => budget, consecLimit: 10 });
    const turn = { active: { from: "u1", token: "old-token" } } as unknown as TurnState;
    if (opts.pause) {
      // 到线暂停：brain=发了暂停提示（等待继续），silent=任务进度静默暂停
      progress.notify({
        userId: "u1",
        content: { kind: "text", text: "进度" },
        pauseNotice: opts.pause === "brain" ? "暂停提示" : undefined,
        send: async () => ({ ok: true }),
      });
    }
    return { budget, progress, turn, ctx: { sends, progress, turn } };
  }

  it("新消息重置预算与暂停；不是「继续」就照常入队，不换 token", () => {
    const { budget, progress, turn, ctx } = makeCtx({ count: 8, inflight: 2, pause: "brain" });
    expect(resetInboundProgress(ctx, "u1", "新消息", "new-token")).toBe("enqueue");
    expect(budget.count).toBe(2);
    expect(progress.pausedOf("u1")).toBe(false);
    expect(progress.awaitingContinueOf("u1")).toBe(false);
    expect((turn.active as { token: string }).token).toBe("old-token");
  });

  it("大脑暂停提示已发出时，「继续」只换 token 恢复、不入队", () => {
    const { budget, progress, turn, ctx } = makeCtx({ count: 8, inflight: 1, pause: "brain" });
    expect(resetInboundProgress(ctx, "u1", " 继续 ", "new-token")).toBe("continue");
    expect(budget.count).toBe(1);
    expect(progress.pausedOf("u1")).toBe(false);
    expect((turn.active as { token: string }).token).toBe("new-token");
  });

  it("任务进度静默暂停时，「继续」不被误吞，仍按普通消息入队", () => {
    const { budget, progress, turn, ctx } = makeCtx({ count: 8, inflight: 1, pause: "silent" });
    expect(progress.pausedOf("u1")).toBe(true);
    expect(resetInboundProgress(ctx, "u1", "继续", "new-token")).toBe("enqueue");
    expect(budget.count).toBe(1);
    expect(progress.pausedOf("u1")).toBe(false);
    expect((turn.active as { token: string }).token).toBe("old-token");
  });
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
