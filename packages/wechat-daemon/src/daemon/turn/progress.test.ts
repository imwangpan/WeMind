import { describe, expect, it, vi } from "vitest";

import type { MessageItem } from "@wemind/wechat-ilink-core";

import { ProgressService, type ProgressContent } from "./progress.js";

const text = (t: string, opts?: { countBudget?: boolean; visible?: boolean }): ProgressContent => ({
  kind: "text",
  text: t,
  opts,
});

const item = (): ProgressContent => ({
  kind: "item",
  item: { type: 1 } as unknown as MessageItem,
  opts: { countBudget: false, visible: false },
});

function makeService(
  count: number,
  extra: Partial<ConstructorParameters<typeof ProgressService>[0]> = {},
) {
  const budget = { count };
  const warn = vi.fn();
  const svc = new ProgressService({
    budgetOf: () => budget,
    consecLimit: 10,
    logger: { warn },
    ...extra,
  });
  return { svc, budget, warn };
}

describe("ProgressService", () => {
  it("未到线：受理并发送进度", async () => {
    const { svc, budget } = makeService(3);
    const send = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const r = svc.notify({ userId: "u1", content: text("进度"), send });
    expect(r.accepted).toBe(true);
    await r.settled;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: "text", text: "进度" });
    expect(svc.pausedOf("u1")).toBe(false);
    expect(budget.count).toBe(3);
  });

  it("到线后只发一次暂停提示；暂停后所有进度静默跳过，touch 不解除；reset 后恢复", async () => {
    const { svc, budget } = makeService(8);
    const send = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const first = svc.notify({
      userId: "u1",
      content: text("心跳"),
      pauseNotice: "暂停提示",
      send,
    });
    expect(first.accepted).toBe(false);
    await first.settled;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: "text", text: "暂停提示" });
    expect(svc.pausedOf("u1")).toBe(true);
    expect(svc.awaitingContinueOf("u1")).toBe(true);

    const second = svc.notify({
      userId: "u1",
      content: text("工具进度"),
      pauseNotice: "暂停提示",
      send,
    });
    expect(second.accepted).toBe(false);
    await second.settled;
    svc.touch("u1"); // 回合自然结束只会 touch，不解除暂停
    expect(svc.pausedOf("u1")).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);

    svc.reset("u1");
    expect(svc.awaitingContinueOf("u1")).toBe(false);
    budget.count = 0;
    const resumed = svc.notify({ userId: "u1", content: text("新窗口进度"), send });
    expect(resumed.accepted).toBe(true);
    await resumed.settled;
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ kind: "text", text: "新窗口进度" });
  });

  it("任务进度到线静默暂停，不单发提示；共享用户后大脑进度也被暂停", async () => {
    const { svc } = makeService(8);
    const send = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const r = svc.notify({ userId: "u1", content: text("🔧 任务 #1 正在调用工具…"), send });
    expect(r.accepted).toBe(false);
    await r.settled;
    expect(send).not.toHaveBeenCalled();
    expect(svc.pausedOf("u1")).toBe(true);
    expect(svc.awaitingContinueOf("u1")).toBe(false); // 静默暂停：用户没看到提示，不能吞「继续」

    const brain = svc.notify({
      userId: "u1",
      content: text("⏳ 仍在处理中…"),
      pauseNotice: "暂停提示",
      send,
    });
    expect(brain.accepted).toBe(false);
    await brain.settled;
    expect(send).not.toHaveBeenCalled();
  });

  it("不可见且不计预算的结构化 item 到线直接跳过，不触发暂停；正常可见进度到线才暂停", async () => {
    const { svc } = makeService(8);
    const send = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const r = svc.notify({ userId: "u1", content: item(), pauseNotice: "暂停提示", send });
    expect(r.accepted).toBe(false);
    await r.settled;
    expect(send).not.toHaveBeenCalled();
    expect(svc.pausedOf("u1")).toBe(false);

    const visible = svc.notify({
      userId: "u1",
      content: text("进度"),
      pauseNotice: "暂停提示",
      send,
    });
    expect(visible.accepted).toBe(false);
    await visible.settled;
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: "text", text: "暂停提示" });
    expect(svc.pausedOf("u1")).toBe(true);
  });

  it("为运行中的任务预留额度：预留后大脑可用的到线点提前", async () => {
    const { svc } = makeService(6, { reserved: () => 2 });
    const send = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const r = svc.notify({ userId: "u1", content: text("进度"), pauseNotice: "暂停提示", send });
    expect(r.accepted).toBe(false);
    await r.settled;
    expect(send.mock.calls[0][0]).toMatchObject({ kind: "text", text: "暂停提示" });
  });

  it("连续失败会累计，成功清零；达到上限后熔断，reset 解除", async () => {
    const { svc } = makeService(0);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValue({ ok: true });
    for (let i = 0; i < 3; i++) {
      const r = svc.notify({ userId: "u1", content: text(`p${i}`), send });
      expect(r.accepted).toBe(true);
      await r.settled;
    }
    // 失败、成功、失败 → 连续失败只有 1，未熔断
    const next = svc.notify({ userId: "u1", content: text("p3"), send });
    expect(next.accepted).toBe(true);
    await next.settled;
    expect(send).toHaveBeenCalledTimes(4);

    svc.reset("u1");
    const fail = vi.fn(async (_content: ProgressContent) => ({ ok: false, error: "network" }));
    for (let i = 0; i < 3; i++) {
      const r = svc.notify({ userId: "u1", content: text(`f${i}`), send: fail });
      expect(r.accepted).toBe(true);
      await r.settled;
    }
    const blocked = svc.notify({ userId: "u1", content: text("f3"), send: fail });
    expect(blocked.accepted).toBe(false);
    await blocked.settled;
    expect(fail).toHaveBeenCalledTimes(3);
    expect(svc.pausedOf("u1")).toBe(false);

    svc.reset("u1");
    const okSend = vi.fn(async (_content: ProgressContent) => ({ ok: true }));
    const recovered = svc.notify({ userId: "u1", content: text("ok"), send: okSend });
    expect(recovered.accepted).toBe(true);
    await recovered.settled;
    expect(okSend).toHaveBeenCalledTimes(1);
  });

  it("暂停提示发送失败仍保持暂停，且不会因后续请求绕过额度", async () => {
    const { svc } = makeService(8, { maxFailures: 1 });
    const send = vi.fn(async (_content: ProgressContent) => {
      throw new Error("network");
    });
    const r = svc.notify({ userId: "u1", content: text("进度"), pauseNotice: "暂停提示", send });
    expect(r.accepted).toBe(false);
    await r.settled;
    expect(send).toHaveBeenCalledTimes(1);
    expect(svc.pausedOf("u1")).toBe(true);
    expect(svc.awaitingContinueOf("u1")).toBe(false); // 提示没发出去，不能吞用户的「继续」

    const after = svc.notify({
      userId: "u1",
      content: text("进度2"),
      pauseNotice: "暂停提示",
      send,
    });
    expect(after.accepted).toBe(false);
    await after.settled;
    expect(send).toHaveBeenCalledTimes(1);
  });
});
