import { describe, expect, it, vi } from "vitest";

import type { MessageItem } from "@wemind/wechat-ilink-core";

import type {
  DeliveryPort,
  HistoryPort,
  InboundMessage,
  TurnAdapter,
  TurnAdapterContext,
  TurnFinalizePatch,
  TurnHandle,
  TurnPolicy,
  TurnRecordInput,
  TurnSpec,
} from "./contracts.js";
import { BrainTurnAdapter } from "./brain-adapter.js";
import { runTurn as kernelRunTurn } from "./kernel.js";
import { ProgressService, type ProgressPort } from "./progress.js";
import { TaskTurnAdapter, taskTurnPolicy } from "../../tasks/task-adapter.js";
import type { WorkerConn, WorkerProgressEvent } from "../../tasks/worker-acp.js";

/** 旧用例只关心回合行为：给一个不设上限的临时进度服务，新用例可显式注入共享实例。 */
function runTurn(
  spec: TurnSpec,
  deps: Omit<Parameters<typeof kernelRunTurn>[1], "progress"> & { progress?: ProgressPort },
): ReturnType<typeof kernelRunTurn> {
  return kernelRunTurn(spec, {
    ...deps,
    progress:
      deps.progress ?? new ProgressService({ budgetOf: () => ({ count: 0 }), consecLimit: 10 }),
  });
}

function inbound(text = "你好", messageId = "m-in"): InboundMessage {
  return { text, messageId, source: "wechat", receivedAt: 1000 };
}

function policy(over: Partial<TurnPolicy> = {}): TurnPolicy {
  return {
    progress: {},
    retry: { maxAttempts: 2, shouldRetry: () => true },
    formatError: (e) => `错误：${e instanceof Error ? e.message : String(e)}`,
    ...over,
  };
}

function makeDelivery(over: Partial<DeliveryPort> = {}) {
  const sent: { text: string; turnId?: number; opts?: unknown }[] = [];
  const base: DeliveryPort = {
    sendText: vi.fn(async (target, text, opts) => {
      sent.push({ text, turnId: target.turnId, opts });
      return { ok: true, messageId: "out-1", kind: "text" as const, body: text, sentAt: 1 };
    }),
    sendMarkdown: vi.fn(async (_t, text) => ({
      ok: true,
      kind: "md" as const,
      body: text,
      sentAt: 1,
    })),
    sendImage: vi.fn(async () => ({ ok: true, kind: "image" as const, sentAt: 1 })),
    sendFile: vi.fn(async () => ({ ok: true, kind: "file" as const, sentAt: 1 })),
    sendItem: vi.fn(async () => ({ ok: true, kind: "item" as const, sentAt: 1 })),
    sendReplyMedia: vi.fn(async (_t, raw) => ({
      sentText: raw,
      receipts: [{ ok: true, kind: "text" as const, body: raw, sentAt: 1 }],
      mediaCount: 0,
    })),
    sendNotice: vi.fn(async (_t, text) => ({
      ok: true,
      kind: "notice" as const,
      body: text,
      sentAt: 1,
    })),
    ...over,
  };
  return { delivery: base, sent };
}

function makeHistory() {
  const records: TurnRecordInput[] = [];
  const finalized: TurnFinalizePatch[] = [];
  const events: unknown[] = [];
  const refs: unknown[] = [];
  const handle: TurnHandle & {
    event(ev: unknown): void;
    recordMessageRef(ref: unknown): void;
    finalize(p: TurnFinalizePatch): void;
    finalized: TurnFinalizePatch[];
    events: unknown[];
    refs: unknown[];
  } = {
    turnId: 42,
    finalized,
    events,
    refs,
    event(ev) {
      events.push(ev);
    },
    recordMessageRef(ref) {
      refs.push(ref);
    },
    recordInbound() {},
    stop() {},
    finalize(p) {
      finalized.push(p);
    },
  };
  const history: HistoryPort = {
    beginTurn(input) {
      records.push(input);
      return handle;
    },
  };
  return { history, records, finalized, events, refs };
}

function makeAdapter(over: Partial<TurnAdapter> = {}): TurnAdapter {
  return {
    buildPrompt: vi.fn(async () => ({ promptText: "拼好的提示", injected: "注入" })),
    ask: vi.fn(async () => ({ text: "答完了", sessionId: "s1" })),
    ...over,
  };
}

function spec(over: Partial<TurnSpec> = {}): TurnSpec {
  return {
    kind: "brain",
    userId: "u1",
    agent: "brain",
    inbound: [inbound()],
    ...over,
  };
}

describe("runTurn 内核", () => {
  it("正常回合：记录入站、事件透传、结果只发一次、finalize 只调一次", async () => {
    const { delivery, sent } = makeDelivery();
    const hist = makeHistory();
    const adapter = makeAdapter();
    const active = new Map<string, TurnHandle>();
    let unregistered = false;
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery,
      history: hist.history,
      activeTurns: {
        register(key, handle) {
          active.set(key, handle);
          return () => {
            unregistered = true;
            active.delete(key);
          };
        },
      },
      clock: { now: () => 5000 },
    });
    expect(outcome.status).toBe("ok");
    expect(outcome.sentText).toBe("答完了");
    expect(hist.records[0]).toMatchObject({
      userId: "u1",
      kind: "brain",
      inputText: "你好",
      inboundMsgs: 1,
      messageId: "m-in",
    });
    expect(hist.records[0].inboundRefs).toHaveLength(1);
    expect(hist.finalized).toHaveLength(1);
    expect(hist.finalized[0]).toMatchObject({ status: "ok", sentText: "答完了", attempts: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("答完了");
    expect(sent[0].turnId).toBe(42);
    expect(active.size).toBe(0);
    expect(unregistered).toBe(true);
    void hist.events;
    void hist.refs;
  });

  it("ask 抛错先重试，重试成功后只 finalize 一次", async () => {
    let calls = 0;
    const adapter = makeAdapter({
      ask: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error("网络抖动");
        return { text: "重试成功", sessionId: "s2" };
      }),
    });
    const hist = makeHistory();
    const { delivery } = makeDelivery();
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy({ retry: { maxAttempts: 2, shouldRetry: () => true } }),
      delivery,
      history: hist.history,
    });
    expect(outcome.status).toBe("ok");
    expect(outcome.sentText).toBe("重试成功");
    expect(hist.finalized).toHaveLength(1);
    expect(hist.finalized[0]).toMatchObject({ status: "ok", attempts: 2 });
    expect(hist.events.some((e) => (e as { type: string }).type === "retry")).toBe(true);
  });

  it("重试耗尽：finalize failed；发送失败时不把草稿当已发出", async () => {
    const adapter = makeAdapter({
      ask: vi.fn(async () => {
        throw new Error("后端挂了");
      }),
    });
    const { delivery } = makeDelivery({
      sendText: vi.fn(async () => ({
        ok: false,
        kind: "text" as const,
        error: "发送失败",
        sentAt: 1,
      })),
    });
    const hist = makeHistory();
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy({ retry: { maxAttempts: 2, shouldRetry: () => true } }),
      delivery,
      history: hist.history,
    });
    expect(outcome.status).toBe("failed");
    expect(outcome.sentText).toBeUndefined();
    expect(hist.finalized).toHaveLength(1);
    expect(hist.finalized[0]).toMatchObject({ status: "failed", attempts: 2 });
    expect(hist.finalized[0].sentText).toBeUndefined();
    expect(hist.events.filter((e) => (e as { type: string }).type === "error")).toHaveLength(1);
  });

  it("stop()：取消信号、调用 adapter.stop、停止后不重试，finalize stopped", async () => {
    const stopSpy = vi.fn(async () => {});
    let captured: TurnHandle | undefined;
    const adapter = makeAdapter({
      ask: vi.fn(
        (input: { signal: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            input.signal.addEventListener("abort", () => reject(new Error("用户停止")));
          }),
      ),
      stop: stopSpy,
    });
    const { delivery, sent } = makeDelivery();
    const hist = makeHistory();
    const p = runTurn(spec(), {
      adapter,
      policy: policy({ retry: { maxAttempts: 3, shouldRetry: () => true } }),
      delivery,
      history: hist.history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    captured?.stop("用户停止");
    const outcome = await p;
    expect(outcome.status).toBe("stopped");
    expect(captured?.turnId).toBe(42);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(hist.finalized).toHaveLength(1);
    expect(hist.finalized[0].status).toBe("stopped");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("已停止这一轮");
    expect(hist.events.some((e) => (e as { type: string }).type === "retry")).toBe(false);
  });

  it("buildPrompt 异常：finally 路径也 finalize failed 且不重复", async () => {
    const adapter = makeAdapter({
      buildPrompt: vi.fn(async () => {
        throw new Error("连不上模型");
      }),
    });
    const hist = makeHistory();
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery: makeDelivery().delivery,
      history: hist.history,
    });
    expect(outcome.status).toBe("failed");
    expect(hist.finalized).toHaveLength(1);
    expect(hist.finalized[0].status).toBe("failed");
    expect(hist.finalized[0].error).toContain("连不上模型");
  });

  it("recordInbound 把晚到的入站消息转交历史句柄", async () => {
    let captured: TurnHandle | undefined;
    const hist = makeHistory();
    const adapter = makeAdapter({
      ask: vi.fn(async (input: { signal: AbortSignal }) => {
        captured?.recordInbound({
          text: "插话",
          messageId: "m-steer",
          source: "wechat",
          receivedAt: 1200,
        });
        void input;
        return { text: "好" };
      }),
    });
    await runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery: makeDelivery().delivery,
      history: hist.history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    expect(captured).toBeDefined();
    expect(hist.refs).toEqual([
      expect.objectContaining({
        messageId: "m-steer",
        direction: "in",
        userId: "u1",
        body: "插话",
      }),
    ]);
  });

  it("adapter 返回 stopped 时发送 partial 停止文案，而不是「（没有内容）」", async () => {
    const realAdapter = new BrainTurnAdapter({ ctx: {} as never });
    const adapter = makeAdapter({
      ask: vi.fn(async () => ({
        text: "",
        status: "stopped" as const,
        meta: { stopped: true, partial: "中断前已经写到这里" },
      })),
      formatOutcome: (result, spec) => realAdapter.formatOutcome(result, spec),
    });
    const { delivery, sent } = makeDelivery();
    const hist = makeHistory();
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery,
      history: hist.history,
    });
    expect(outcome.status).toBe("stopped");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("中断前已经写到这里");
    expect(sent[0].text).not.toContain("（没有内容）");
    expect(hist.finalized[0].status).toBe("stopped");
  });

  it("ok 回合空文本且无媒体：按失败提示，不再发「（没有内容）」", async () => {
    const adapter = makeAdapter({ ask: vi.fn(async () => ({ text: "", sessionId: "s1" })) });
    const { delivery, sent } = makeDelivery();
    const hist = makeHistory();
    const outcome = await runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery,
      history: hist.history,
    });
    expect(outcome.status).toBe("failed");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("错误：agent 没有返回任何内容");
    expect(sent[0].text).not.toContain("（没有内容）");
    expect(hist.finalized[0].status).toBe("failed");
  });

  it("BrainTurnAdapter 空文本 ok 回合不再自行补「（没有内容）」", () => {
    const realAdapter = new BrainTurnAdapter({ ctx: {} as never });
    const draft = realAdapter.formatOutcome({ text: "", status: "ok" }, spec());
    expect(draft.text).toBe("");
  });

  it("staged 附件：同回合去重、最多 20 个，finalize 时统一交给 sendReplyMedia", async () => {
    let captured: TurnHandle | undefined;
    const sendReplyMedia = vi.fn(
      async (
        _t: Parameters<DeliveryPort["sendReplyMedia"]>[0],
        raw: string,
        _o?: Parameters<DeliveryPort["sendReplyMedia"]>[2],
        staged?: unknown[],
      ) => ({
        sentText: raw,
        receipts: [
          { ok: true, kind: "text" as const, body: raw, sentAt: 1 },
          ...(staged ?? []).map(() => ({ ok: true, kind: "file" as const, sentAt: 1 })),
        ],
        mediaCount: staged?.length ?? 0,
      }),
    ) satisfies DeliveryPort["sendReplyMedia"];
    const { delivery } = makeDelivery({ sendReplyMedia });
    const hist = makeHistory();
    const adapter = makeAdapter({
      replyMode: "reply-media",
      ask: vi.fn(async () => {
        const item = {
          sourceKey: "/tmp/a.png",
          kind: "image" as const,
          name: "a.png",
          size: 1,
          data: Buffer.from("x"),
        };
        expect(captured?.stageAttachment?.(item)).toMatchObject({ ok: true, alreadyStaged: false });
        expect(captured?.stageAttachment?.(item)).toMatchObject({ ok: true, alreadyStaged: true });
        for (let i = 1; i < 20; i++) {
          const r = captured?.stageAttachment?.({
            ...item,
            sourceKey: `/tmp/${i}.png`,
            name: `${i}.png`,
          });
          expect(r?.ok).toBe(true);
        }
        const over = captured?.stageAttachment?.({
          ...item,
          sourceKey: "/tmp/over.png",
          name: "over.png",
        });
        expect(over).toMatchObject({ ok: false, code: "TOO_MANY_FILES" });
        return { text: "在这" };
      }),
    });
    const outcome = await runTurn(spec({ cwd: "/tmp" }), {
      adapter,
      policy: policy(),
      delivery,
      history: hist.history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    expect(outcome.status).toBe("ok");
    expect(captured?.cwd).toBe("/tmp");
    expect(sendReplyMedia).toHaveBeenCalledTimes(1);
    const staged = sendReplyMedia.mock.calls[0]?.[3] as unknown[];
    expect(staged).toHaveLength(20);
    expect(outcome.outMedia).toBe(20);
  });

  it("停止后丢弃已暂存附件（不再发送，并拒绝继续暂存）", async () => {
    let captured: TurnHandle | undefined;
    const sendReplyMedia = vi.fn(
      async (
        _t: Parameters<DeliveryPort["sendReplyMedia"]>[0],
        raw: string,
        _o?: Parameters<DeliveryPort["sendReplyMedia"]>[2],
        _staged?: unknown[],
      ) => ({
        sentText: raw,
        receipts: [{ ok: true, kind: "text" as const, body: raw, sentAt: 1 }],
        mediaCount: 0,
      }),
    ) satisfies DeliveryPort["sendReplyMedia"];
    const { delivery } = makeDelivery({ sendReplyMedia });
    const adapter = makeAdapter({
      replyMode: "reply-media",
      ask: vi.fn(
        (input: { signal: AbortSignal }) =>
          new Promise<{ text: string; status: "stopped"; meta: { stopped: true } }>((resolve) => {
            input.signal.addEventListener("abort", () =>
              resolve({ text: "", status: "stopped", meta: { stopped: true } }),
            );
          }),
      ),
    });
    const p = runTurn(spec(), {
      adapter,
      policy: policy(),
      delivery,
      history: makeHistory().history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    const item = {
      sourceKey: "/tmp/a.png",
      kind: "image" as const,
      name: "a.png",
      size: 1,
      data: Buffer.from("x"),
    };
    expect(captured?.stageAttachment?.(item)?.ok).toBe(true);
    captured?.stop("用户停止");
    expect(captured?.stageAttachment?.(item)).toMatchObject({ ok: false, code: "NO_ACTIVE_TURN" });
    await p;
    expect(sendReplyMedia).toHaveBeenCalledTimes(1);
    expect(sendReplyMedia.mock.calls[0]?.[1]).toContain("已丢弃 1 个暂存的附件");
    expect(sendReplyMedia.mock.calls[0]?.[3]).toEqual([]);
  });

  it("单回合暂存总大小超过 500MB 时拒绝继续暂存", async () => {
    let captured: TurnHandle | undefined;
    let resolveAsk!: (v: { text: string }) => void;
    const p = runTurn(spec(), {
      adapter: makeAdapter({
        ask: vi.fn(() => new Promise<{ text: string }>((resolve) => (resolveAsk = resolve))),
      }),
      policy: policy(),
      delivery: makeDelivery().delivery,
      history: makeHistory().history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    const big = {
      sourceKey: "/tmp/big.bin",
      kind: "file" as const,
      name: "big.bin",
      size: 300 * 1024 * 1024,
      data: Buffer.from("x"),
    };
    expect(captured?.stageAttachment?.(big)?.ok).toBe(true);
    expect(captured?.stageAttachment?.({ ...big, sourceKey: "/tmp/big2.bin" })).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
    resolveAsk({ text: "ok" });
    await p;
  });

  it("回合失败时丢弃暂存并在错误文案中提示数量", async () => {
    let captured: TurnHandle | undefined;
    let rejectAsk!: (e: Error) => void;
    const sendReplyMedia = vi.fn();
    const { delivery, sent } = makeDelivery({ sendReplyMedia });
    const p = runTurn(spec(), {
      adapter: makeAdapter({
        ask: vi.fn(() => new Promise<{ text: string }>((_resolve, reject) => (rejectAsk = reject))),
      }),
      policy: policy({ retry: { maxAttempts: 1, shouldRetry: () => false } }),
      delivery,
      history: makeHistory().history,
      activeTurns: {
        register(_key, handle) {
          captured = handle;
          return () => {};
        },
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(
      captured?.stageAttachment?.({
        sourceKey: "/tmp/a.png",
        kind: "image",
        name: "a.png",
        size: 1,
        data: Buffer.from("x"),
      })?.ok,
    ).toBe(true);
    rejectAsk(new Error("boom"));
    await p;
    expect(sendReplyMedia).not.toHaveBeenCalled();
    expect(sent.at(-1)?.text).toContain("错误：boom");
    expect(sent.at(-1)?.text).toContain("已丢弃 1 个暂存的附件");
  });

  it("到线后心跳/工具进度不发送，仅发一次暂停提示，最终答案照发", async () => {
    const budget = { count: 8 };
    const progress = new ProgressService({ budgetOf: () => budget, consecLimit: 10 });
    const { delivery, sent } = makeDelivery();
    let ctx: TurnAdapterContext | undefined;
    let releaseAsk!: (r: { text: string }) => void;
    const adapter = makeAdapter({
      buildPrompt: vi.fn(async (input) => {
        ctx = input.context;
        return { promptText: "p", injected: "i" };
      }),
      ask: vi.fn(() => new Promise<{ text: string }>((resolve) => (releaseAsk = resolve))),
    });
    const p = runTurn(spec(), {
      adapter,
      policy: policy({
        progress: {
          ackMs: 1,
          ackText: "ACK",
          heartbeatMs: 1,
          heartbeatText: () => "HEARTBEAT",
          pauseNotice: "PAUSE",
        },
      }),
      delivery,
      history: makeHistory().history,
      progress,
    });
    await vi.waitFor(() => expect(sent.some((s) => s.text === "PAUSE")).toBe(true));
    await new Promise((r) => setTimeout(r, 15)); // 多次心跳到点，仍应被暂停拦住
    expect(sent.some((s) => s.text === "HEARTBEAT" || s.text === "ACK")).toBe(false);
    expect(ctx?.progress?.text("工具进度")).toBe(false);
    expect(ctx?.progress?.item({ type: 1 } as MessageItem, "回退文本")).toBe(false);
    expect(progress.pausedOf("u1")).toBe(true);
    expect(sent.map((s) => s.text)).toEqual(["PAUSE"]);
    releaseAsk({ text: "最终答案" });
    await p;
    expect(sent.map((s) => s.text)).toEqual(["PAUSE", "最终答案"]);
    expect(budget.count).toBe(8);
  });

  it("大脑与 worker 共用同一进度服务：大脑暂停后，任务工具进度被跳过，任务结果照发", async () => {
    const budget = { count: 8 };
    const progress = new ProgressService({ budgetOf: () => budget, consecLimit: 10 });

    let brainCtx: TurnAdapterContext | undefined;
    const brain = makeAdapter({
      buildPrompt: vi.fn(async (input) => {
        brainCtx = input.context;
        return { promptText: "p", injected: "i" };
      }),
      ask: vi.fn(async () => {
        brainCtx?.progress?.text("大脑心跳");
        return { text: "大脑答案" };
      }),
    });
    const { delivery, sent } = makeDelivery();
    await runTurn(spec(), {
      adapter: brain,
      policy: policy({ progress: { pauseNotice: "PAUSE" } }),
      delivery,
      history: makeHistory().history,
      progress,
    });
    expect(sent.map((s) => s.text)).toEqual(["PAUSE", "大脑答案"]);

    const conn = {
      ask: vi.fn(async (_p: string, _s: string, onEvent: (ev: WorkerProgressEvent) => void) => {
        onEvent({ type: "tool", phase: "start", toolCallId: "c1", title: "read_file" });
        return "任务输出";
      }),
      usageOf: vi.fn(() => undefined),
      sessionIdOf: vi.fn(() => "task-session"),
      cancelTurn: vi.fn(),
    } as unknown as WorkerConn;
    const task = new TaskTurnAdapter({
      taskId: 9,
      sessionKey: "task-9",
      agent: "worker",
      conn,
      wasResume: false,
      progress: true,
      classifyError: () => "other",
      formatSuccess: (raw) => raw,
      formatStopped: (raw) => raw,
      formatError: (_k, e) => String(e),
      isStoppedByUser: () => false,
    });
    await runTurn(spec({ kind: "task", taskId: 9, agent: "worker" }), {
      adapter: task,
      policy: taskTurnPolicy(
        (_k, e) => String(e),
        () => "other",
      ),
      delivery,
      history: makeHistory().history,
      progress,
    });
    expect(conn.ask).toHaveBeenCalledTimes(1);
    expect(sent.map((s) => s.text)).toEqual(["PAUSE", "大脑答案", "任务输出"]);
    expect(sent.some((s) => s.text.includes("任务 #9"))).toBe(false);
  });

  it("任务工具进度先到线时静默暂停，之后大脑进度也被跳过且不补发暂停提示", async () => {
    const budget = { count: 8 };
    const progress = new ProgressService({ budgetOf: () => budget, consecLimit: 10 });
    const { delivery, sent } = makeDelivery();
    const conn = {
      ask: vi.fn(async (_p: string, _s: string, onEvent: (ev: WorkerProgressEvent) => void) => {
        onEvent({ type: "tool", phase: "start", toolCallId: "c2", title: "bash" });
        return "任务输出";
      }),
      usageOf: vi.fn(() => undefined),
      sessionIdOf: vi.fn(() => "task-session"),
      cancelTurn: vi.fn(),
    } as unknown as WorkerConn;
    const task = new TaskTurnAdapter({
      taskId: 2,
      sessionKey: "task-2",
      agent: "worker",
      conn,
      wasResume: false,
      progress: true,
      classifyError: () => "other",
      formatSuccess: (raw) => raw,
      formatStopped: (raw) => raw,
      formatError: (_k, e) => String(e),
      isStoppedByUser: () => false,
    });
    await runTurn(spec({ kind: "task", taskId: 2, agent: "worker" }), {
      adapter: task,
      policy: taskTurnPolicy(
        (_k, e) => String(e),
        () => "other",
      ),
      delivery,
      history: makeHistory().history,
      progress,
    });
    expect(sent.map((s) => s.text)).toEqual(["任务输出"]);
    expect(progress.pausedOf("u1")).toBe(true);

    let brainCtx: TurnAdapterContext | undefined;
    const brain = makeAdapter({
      buildPrompt: vi.fn(async (input) => {
        brainCtx = input.context;
        return { promptText: "p", injected: "i" };
      }),
      ask: vi.fn(async () => {
        brainCtx?.progress?.text("大脑心跳");
        return { text: "大脑答案" };
      }),
    });
    await runTurn(spec(), {
      adapter: brain,
      policy: policy({ progress: { pauseNotice: "PAUSE" } }),
      delivery,
      history: makeHistory().history,
      progress,
    });
    expect(sent.map((s) => s.text)).toEqual(["任务输出", "大脑答案"]);
  });
});
