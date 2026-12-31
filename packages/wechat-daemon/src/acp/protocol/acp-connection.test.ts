import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedAgent } from "../../agents/brain-agents.js";
import {
  AcpMethodError,
  applyAcpModel,
  applyAcpSessionMode,
  availableAcpModes,
  acpTurnFirstFrameMs,
  acpTurnEmpty,
  acpStopReason,
  acpUsageOf,
  beginAcpTurn,
  clearAcpTurn,
  declaredToolTimeoutMs,
  drainAcpReplay,
  feedAcpStdout,
  handleAcpFrame,
  isPromptStall,
  isUserStop,
  newTurnState,
  noteAcpStartupInfo,
  promptAcp,
  requestAcp,
  writeRequestFrame,
  type AcpHost,
  type AcpPending,
} from "./acp-connection.js";
import { LineDecoder } from "../../shared/io/line-decoder.js";

function fakeAgent(overrides: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return { name: "fake", ...overrides } as ResolvedAgent;
}

function fakeHost(overrides: Partial<AcpHost> = {}) {
  const pending = new Map<number, AcpPending>();
  const turn = newTurnState();
  const state = { lastFrameAt: 0, frameSeq: 0 };
  const written: Record<string, any>[] = [];
  const logs: string[] = [];
  let id = 0;
  const host: AcpHost = {
    pending,
    turn,
    state,
    hasProcess: () => true,
    noProcessMessage: "no acp process",
    nextId: () => ++id,
    write: (payload) => written.push(payload),
    log: (message) => logs.push(message),
    ...overrides,
  };
  return { host, pending, turn, state, written, logs };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("首帧耗时", () => {
  it("只统计本回合绑定的会话，并且只记第一帧", () => {
    vi.useFakeTimers();
    const { host, turn } = fakeHost();
    vi.setSystemTime(new Date(1_000));
    beginAcpTurn(turn, "sid-1");
    vi.setSystemTime(new Date(1_250));
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "other",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } },
        },
      },
      host,
    );
    expect(acpTurnFirstFrameMs(turn)).toBe(-1);
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "sid-1",
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x" } },
        },
      },
      host,
    );
    expect(acpTurnFirstFrameMs(turn)).toBe(250);
    vi.setSystemTime(new Date(9_000));
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "sid-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "y" } },
        },
      },
      host,
    );
    expect(acpTurnFirstFrameMs(turn)).toBe(250);
  });
});

describe("handleAcpFrame（响应 / 反向请求 / session/update）", () => {
  it("按 id 兑现普通响应，未知 id 静默忽略", () => {
    const { host, pending } = fakeHost();
    let got: unknown;
    pending.set(7, {
      resolve: (v) => {
        got = v;
      },
      reject: () => {
        throw new Error("不该 reject");
      },
      clear: () => {},
      method: "session/new",
    });
    handleAcpFrame({ id: 7, result: { sessionId: "s1" } }, host);
    handleAcpFrame({ id: 99, result: { ignored: true } }, host);
    expect(got).toEqual({ sessionId: "s1" });
    expect(pending.has(7)).toBe(false);
    expect(host.state.frameSeq).toBe(2);
  });

  it("错误响应 → reject，错误详情进日志", () => {
    const { host, pending, logs } = fakeHost();
    let err: Error | undefined;
    pending.set(3, {
      resolve: () => {
        throw new Error("不该 resolve");
      },
      reject: (e) => {
        err = e;
      },
      clear: () => {},
      method: "session/load",
    });
    handleAcpFrame({ id: 3, error: { code: -32601, message: "no" } }, host);
    expect(err?.message).toContain("-32601");
    expect(logs.some((l) => l.includes("session/load#3 ERROR"))).toBe(true);
  });

  it("反向请求走共用应答器：权限默认放行、未知 method 回 -32601", () => {
    const { host, written } = fakeHost();
    handleAcpFrame(
      {
        id: 11,
        method: "session/request_permission",
        params: { options: [{ optionId: "a", kind: "allow_once" }] },
      },
      host,
    );
    expect(written[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      result: { outcome: { outcome: "selected", optionId: "a" } },
    });
    handleAcpFrame({ id: 12, method: "fs/read_text_file", params: {} }, host);
    expect(written[1]).toMatchObject({ id: 12, error: { code: -32601 } });
  });

  it("session/update：文本拼接、进度事件只报一次、工具按 toolCallId 去重", () => {
    const { host, turn } = fakeHost();
    const events: string[] = [];
    beginAcpTurn(turn, "s1", (ev) => events.push(ev.type));
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你" } },
        },
      },
      host,
    );
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好" } },
        },
      },
      host,
    );
    expect(turn.assembling.get("s1")?.join("")).toBe("你好");
    // 每个片段都发一次 answer，正文随事件带出；记录器负责把连续片段合并成一条事件。
    expect(events.filter((e) => e === "answer")).toHaveLength(2);
    expect(events.filter((e) => e === "activity")).toHaveLength(2);

    const tool = {
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "运行测试",
          kind: "execute",
        },
      },
    };
    handleAcpFrame(tool, host);
    handleAcpFrame(tool, host);
    expect(events.filter((e) => e === "tool")).toHaveLength(1);
    expect(turn.seenUpdateTypes.has("tool_call")).toBe(true);
  });

  it("pi-acp 的启动摘要（## Skills 路径清单）不进答复，后面的真回复照常拼", () => {
    const { host, turn } = fakeHost();
    const events: string[] = [];
    const note = "## Skills\n- C:\\Users\\me\\.pi\\agent\\skills\\x\\SKILL.md\n";
    noteAcpStartupInfo(host, "s2", { _meta: { piAcp: { startupInfo: note } } });
    beginAcpTurn(turn, "s2", (ev) => events.push(ev.type));
    const chunk = (text: string) =>
      handleAcpFrame(
        {
          method: "session/update",
          params: {
            sessionId: "s2",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
        },
        host,
      );

    chunk(note);
    expect(turn.assembling.get("s2")?.join("")).toBe("");
    expect(events).not.toContain("answer"); // 只有启动摘要的帧不该算「开始回答」

    chunk("收到");
    expect(turn.assembling.get("s2")?.join("")).toBe("收到");
    expect(events).toContain("answer");
  });

  it("启动摘要混在同一个 chunk 前面时，只丢摘要；没有 _meta 的 agent 原样保留", () => {
    const { host, turn } = fakeHost();
    const note = "## Context\n- /repo/AGENTS.md\n";
    noteAcpStartupInfo(host, "s3", { _meta: { piAcp: { startupInfo: note } } });
    expect(host.startupNotes?.get("s3")).toBe(note);
    beginAcpTurn(turn, "s3");
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s3",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `${note}\n跑完了` },
          },
        },
      },
      host,
    );
    expect(turn.assembling.get("s3")?.join("")).toBe("跑完了");

    // 其它 agent 的 session/new 不带 _meta → 不记、不过滤
    noteAcpStartupInfo(host, "s4", { sessionId: "s4" });
    expect(host.startupNotes?.has("s4")).toBe(false);
    beginAcpTurn(turn, "s4");
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s4",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: note } },
        },
      },
      host,
    );
    expect(turn.assembling.get("s4")?.join("")).toBe(note);
  });

  it("思考片段逐条发 thinking（带原文）；工具 purpose/detail 从 rawInput 提取", () => {
    const { host, turn } = fakeHost();
    const events: Array<{ type: string; purpose?: string; detail?: string }> = [];
    beginAcpTurn(turn, "s1", (ev) => events.push(ev));
    const thought = {
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "想" },
        },
      },
    };
    handleAcpFrame(thought, host);
    handleAcpFrame(thought, host);
    expect(events.filter((e) => e.type === "thinking")).toHaveLength(2);

    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t2",
            title: "bash",
            kind: "execute",
            rawInput: { __tool_use_purpose: "跑测试" },
          },
        },
      },
      host,
    );
    expect(events.find((e) => e.type === "tool")?.purpose).toBe("跑测试");

    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t3",
            title: "bash",
            kind: "execute",
            rawInput: { command: "npm test\n--watch" },
          },
        },
      },
      host,
    );
    expect(events.filter((e) => e.type === "tool").at(-1)?.detail).toBe("npm test --watch");
  });

  it("工具进度：首帧 start、终态 end；重复终态不重复发", () => {
    const { host, turn } = fakeHost();
    const tools: Array<{ phase?: string; toolCallId?: string; status?: string }> = [];
    beginAcpTurn(turn, "s1", (ev) => {
      if (ev.type === "tool") tools.push(ev);
    });
    const frame = (update: Record<string, unknown>) =>
      handleAcpFrame({ method: "session/update", params: { sessionId: "s1", update } }, host);

    frame({ sessionUpdate: "tool_call", toolCallId: "t1", title: "bash", kind: "execute" });
    expect(tools).toEqual([expect.objectContaining({ phase: "start", toolCallId: "t1" })]);

    frame({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
    expect(tools).toHaveLength(1);

    frame({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    frame({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    expect(tools).toEqual([
      expect.objectContaining({ phase: "start", toolCallId: "t1" }),
      expect.objectContaining({ phase: "end", toolCallId: "t1", status: "completed" }),
    ]);
    expect(turn.endedTools.has("t1")).toBe(true);
  });

  it("首帧就是终态时补一个 end；没有 toolCallId 时用 title 兜底", () => {
    const { host, turn } = fakeHost();
    const tools: Array<{ phase?: string; toolCallId?: string; status?: string }> = [];
    beginAcpTurn(turn, "s1", (ev) => {
      if (ev.type === "tool") tools.push(ev);
    });
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            title: "read file",
            kind: "read",
            status: "failed",
          },
        },
      },
      host,
    );
    expect(tools.map((t) => t.phase)).toEqual(["start", "end"]);
    expect(tools.every((t) => t.toolCallId === "read file")).toBe(true);
    expect(tools[1]?.status).toBe("failed");
  });
});

describe("requestAcp（写帧 / 超时）", () => {
  it("写出 JSON-RPC 帧；响应到达后兑现", async () => {
    const { host, written } = fakeHost();
    const p = requestAcp(host, "session/new", { cwd: "/x" }, 1000);
    expect(written[0]).toMatchObject({ jsonrpc: "2.0", id: 1, method: "session/new" });
    handleAcpFrame({ id: 1, result: { sessionId: "s1" } }, host);
    await expect(p).resolves.toEqual({ sessionId: "s1" });
  });

  it("超时按方法名报错，并把 pending 清掉", async () => {
    vi.useFakeTimers();
    const { host, pending } = fakeHost();
    const p = requestAcp(host, "initialize", {}, 50);
    const assertion = expect(p).rejects.toThrow("initialize timeout after 50ms");
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
    expect(pending.size).toBe(0);
  });

  it("软超时只通知一次、不拒绝请求；硬超时仍拒绝", async () => {
    vi.useFakeTimers();
    const { host, pending } = fakeHost();
    let slow = 0;
    const p = requestAcp(host, "session/load", {}, 1000, undefined, {
      timeoutMs: 200,
      onSlow: () => {
        slow += 1;
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(slow).toBe(1);
    expect(pending.size).toBe(1);
    handleAcpFrame({ id: 1, result: { ok: true } }, host);
    await expect(p).resolves.toEqual({ ok: true });
    expect(slow).toBe(1);

    const p2 = requestAcp(host, "session/load", {}, 1000, undefined, {
      timeoutMs: 200,
      onSlow: () => {
        slow += 1;
      },
    });
    const assertion = expect(p2).rejects.toThrow("session/load timeout after 1000ms");
    await vi.advanceTimersByTimeAsync(1100);
    await assertion;
    expect(slow).toBe(2);
    expect(pending.size).toBe(0);
  });

  it("没有进程时直接拒绝（不写帧）", async () => {
    const { host, written } = fakeHost({ hasProcess: () => false });
    await expect(requestAcp(host, "initialize", {}, 1000)).rejects.toThrow("no acp process");
    expect(written).toEqual([]);
  });
});

describe("promptAcp（首帧 / 空闲；没有总时长闸）", () => {
  it("本回合从未出帧 → no-first-frame", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      {
        idleMs: 20_000,
        idleCeilingMs: 100_000,
        firstFrameMs: 10_000,
      },
    );
    const assertion = expect(p).rejects.toThrow("no-first-frame timeout");
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(6_000); // 发 session/cancel 后再等 cancelMs 才判死
    await assertion;
  });

  it("出过帧后长时间静默 → idle（不是首帧超时）", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      {
        idleMs: 10_000,
        idleCeilingMs: 100_000,
        firstFrameMs: 5_000,
      },
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(6_000);
    handleAcpFrame({ method: "session/update", params: { sessionId: "s", update: {} } }, host);
    await vi.advanceTimersByTimeAsync(16_000);
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("一直在出帧就永不取消：跑过原来那个「硬上限」也照常等结果", async () => {
    vi.useFakeTimers();
    const { host, pending, written } = fakeHost();
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      {
        idleMs: 20_000,
        idleCeilingMs: 10_000,
        firstFrameMs: 5_000,
      },
    );
    let settled = false;
    void p.then(
      () => (settled = true),
      () => (settled = true),
    );
    // 每 5s 一帧：一直有动静，但早就跑过 10s「硬上限」的 5 倍
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      handleAcpFrame({ method: "session/update", params: { sessionId: "s", update: {} } }, host);
    }
    expect(settled, "有帧就不该被判死").toBe(false);
    expect(written.some((w) => w.method === "session/cancel")).toBe(false);
    const [id] = [...pending.keys()];
    handleAcpFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }, host);
    await expect(p).resolves.toMatchObject({ stopReason: "end_turn" });
  });
});

describe("promptAcp（在途工具自报时长 / 警告阶梯）", () => {
  const toolCall = (rawInput: Record<string, unknown>, status = "in_progress") => ({
    method: "session/update",
    params: {
      sessionId: "s",
      update: { sessionUpdate: "tool_call", toolCallId: "t1", status, rawInput },
    },
  });

  it("工具声明 timeout=300s → 空闲预算放宽到 330s，不会在 2 分钟时误杀", async () => {
    vi.useFakeTimers();
    const { host, turn, pending } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000, toolIdleMs: 20_000 },
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(toolCall({ command: "sleep 300", timeout: 300 }), host);
    await vi.advanceTimersByTimeAsync(200_000); // 早就超过 idleMs，但预算被声明值放宽
    expect(pending.size).toBe(1);
    await vi.advanceTimersByTimeAsync(140_000); // 341s：超过 300s + 30s 余量
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("工具没声明 timeout → 用 toolIdleMs 兜底，而不是固定 idleMs", async () => {
    vi.useFakeTimers();
    const { host, turn, pending } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000, toolIdleMs: 60_000 },
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(toolCall({ command: "curl -s https://example.com" }), host);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(pending.size).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000); // 71s：超过 60s 兜底
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("工具结束后预算回到 idleMs", async () => {
    vi.useFakeTimers();
    const { host, turn } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000 },
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(toolCall({ command: "sleep 300", timeout: 300 }), host);
    await vi.advanceTimersByTimeAsync(2_000);
    handleAcpFrame(toolCall({ command: "sleep 300", timeout: 300 }, "completed"), host);
    await vi.advanceTimersByTimeAsync(20_000); // 结束后只剩 idleMs=10s
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("超预算先警告、宽限期内不杀；取消后仍不回来才判死", async () => {
    vi.useFakeTimers();
    const { host, turn, pending, logs } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000, graceMs: 30_000 },
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(toolCall({ command: "build" }), host);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(logs.some((l) => l.includes("超出预算") && l.includes("再等 30s"))).toBe(true);
    expect(logs.some((l) => l.includes("t1"))).toBe(true);
    expect(pending.size).toBe(1); // 宽限期内不杀
    await vi.advanceTimersByTimeAsync(40_000);
    await vi.advanceTimersByTimeAsync(6_000); // 宽限过后发 session/cancel，再等 cancelMs
    await assertion;
  });

  it("判死前先发 session/cancel；agent 忽略才等 cancelMs 掐进程", async () => {
    vi.useFakeTimers();
    const { host, turn, pending, written } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000, cancelMs: 5_000 },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
        },
      },
      host,
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(16_000);
    const cancel = written.find((w) => w.method === "session/cancel");
    expect(cancel, "超预算后应先发 session/cancel").toBeTruthy();
    expect(cancel?.params?.sessionId).toBe("s");
    expect(pending.size).toBe(1); // 取消只是「先礼」，还没掐进程
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });

  it("agent 回 stopReason=cancelled 时按停滞抛出（让上层重建重试），不把半截回答当成功", async () => {
    vi.useFakeTimers();
    const { host, turn, pending, written } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      { idleMs: 10_000, idleCeilingMs: 600_000, firstFrameMs: 5_000, cancelMs: 30_000 },
    );
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
        },
      },
      host,
    );
    const assertion = expect(p).rejects.toThrow("idle timeout");
    await vi.advanceTimersByTimeAsync(16_000);
    expect(written.some((w) => w.method === "session/cancel")).toBe(true);
    const [id] = [...pending.keys()];
    handleAcpFrame({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }, host);
    await assertion;
  });

  it("在途工具声明的时长被 idleCeilingMs 夹住：超了仍报 idle（可重建重试）", async () => {
    vi.useFakeTimers();
    const { host, turn, written } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      {
        idleMs: 10_000,
        idleCeilingMs: 12_000,
        firstFrameMs: 5_000,
        toolIdleMs: 30_000,
        cancelMs: 5_000,
      },
    );
    // 先挂上拒绝处理器：定时器推进时就可能 reject，晚了 vitest 会记成 unhandled rejection。
    const outcome = p.then(
      (v) => ({ ok: true as const, v }),
      (e: Error) => ({ ok: false as const, e }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    // 声明 300s 的工具在跑：idle 预算被顶到 30s，只有 cap 能兜底
    handleAcpFrame(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            status: "in_progress",
            rawInput: { timeout: 300 },
          },
        },
      },
      host,
    );
    await vi.advanceTimersByTimeAsync(15_000); // 16s：声明的 300s 被夹到 12s，已超
    expect(written.some((w) => w.method === "session/cancel")).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    const res = await outcome;
    expect(res.ok, "超预算必须拒绝，不能当成功").toBe(false);
    const err = res.ok ? new Error("resolved") : res.e;
    expect(err.message).toContain("idle timeout");
    expect(isPromptStall(err), "idle 可以重建重试").toBe(true);
  });

  it("idle 取消后 agent 立刻回 cancelled：仍报 idle，不会把半截当成功", async () => {
    vi.useFakeTimers();
    const { host, turn, pending } = fakeHost();
    beginAcpTurn(turn, "s");
    const p = promptAcp(
      host,
      { sessionId: "s", prompt: [] },
      {
        idleMs: 10_000,
        idleCeilingMs: 12_000,
        firstFrameMs: 5_000,
        toolIdleMs: 30_000,
        cancelMs: 30_000,
      },
    );
    const outcome = p.then(
      (v) => ({ ok: true as const, v }),
      (e: Error) => ({ ok: false as const, e }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    handleAcpFrame(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "t1",
            status: "in_progress",
            rawInput: { timeout: 300 },
          },
        },
      },
      host,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const [id] = [...pending.keys()];
    handleAcpFrame({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } }, host);
    const res = await outcome;
    expect(res.ok).toBe(false);
    const err = res.ok ? new Error("resolved") : res.e;
    expect(err.message).toContain("idle timeout");
    expect(isPromptStall(err)).toBe(true);
  });

  it("declaredToolTimeoutMs：小于 3600 当秒，否则当毫秒，非法值忽略", () => {
    expect(declaredToolTimeoutMs({ timeout: 300 })).toBe(300_000);
    expect(declaredToolTimeoutMs({ timeout: 30_000 })).toBe(30_000);
    expect(declaredToolTimeoutMs({ timeoutMs: 45_000 })).toBe(45_000);
    expect(declaredToolTimeoutMs({ timeout: "300" })).toBeUndefined();
    expect(declaredToolTimeoutMs({ timeout: 0 })).toBeUndefined();
    expect(declaredToolTimeoutMs(null)).toBeUndefined();
  });
});

describe("模型与模式设置", () => {
  it("applyAcpModel：无 model / modelArg 时跳过；有 model 时发 set_config_option", async () => {
    const { host, written } = fakeHost();
    await applyAcpModel(host, fakeAgent(), "s1", 1000);
    await applyAcpModel(host, fakeAgent({ model: "m", modelArg: "--model" }), "s1", 1000);
    expect(written).toEqual([]);

    const p = applyAcpModel(host, fakeAgent({ model: "m" }), "s1", 1000);
    expect(written[0]).toMatchObject({
      method: "session/set_config_option",
      params: { sessionId: "s1", configId: "model", value: "m" },
    });
    handleAcpFrame({ id: 1, result: {} }, host);
    await p;
  });

  it("applyAcpModel：agent 拒绝旧 model id 时只告警，不把整轮打成失败", async () => {
    const { host, logs } = fakeHost();
    const p = applyAcpModel(host, fakeAgent({ model: "stale" }), "s1", 1000);
    handleAcpFrame({ id: 1, error: { code: -32602, message: "unknown model option" } }, host);
    await expect(p).resolves.toBeUndefined();
    expect(logs.some((l) => l.includes("model set failed"))).toBe(true);
    expect(logs.some((l) => l.includes("unknown model option"))).toBe(true);
  });

  it("availableAcpModes：无 modes → null；有则取 id", () => {
    expect(availableAcpModes({})).toBeNull();
    expect(availableAcpModes({ modes: { availableModes: [{ id: "a" }, "b"] } })).toEqual([
      "a",
      "b",
    ]);
  });

  it("applyAcpSessionMode：可用列表不含目标 → 跳过；请求失败只记日志不抛", async () => {
    const { host, written, logs } = fakeHost();
    await applyAcpSessionMode(host, fakeAgent({ sessionMode: "bypass" }), "s1", ["ask"], 1000);
    expect(written).toEqual([]);
    expect(logs.some((l) => l.includes("跳过"))).toBe(true);

    const p = applyAcpSessionMode(host, fakeAgent({ sessionMode: "bypass" }), "s1", null, 1000);
    handleAcpFrame({ id: 1, error: { code: -32601, message: "no" } }, host);
    await expect(p).resolves.toBeUndefined();
    expect(logs.some((l) => l.includes("session mode set failed"))).toBe(true);
  });

  it("applyAcpSessionMode：成功路径发出 set_mode；没配 sessionMode 时完全不写帧", async () => {
    const { host, written, logs } = fakeHost();
    const p = applyAcpSessionMode(host, fakeAgent({ sessionMode: "bypass" }), "s1", null, 1000);
    expect(written[0]).toMatchObject({
      method: "session/set_mode",
      params: { sessionId: "s1", modeId: "bypass" },
    });
    handleAcpFrame({ id: 1, result: {} }, host);
    await p;
    expect(logs.some((l) => l.includes("session mode set bypass"))).toBe(true);

    const second = fakeHost();
    await applyAcpSessionMode(second.host, fakeAgent(), "s1", null, 1000);
    expect(second.written).toEqual([]);
  });
});

describe("drainAcpReplay（load 后等历史回放安静）", () => {
  it("replayOnLoad=false 立即返回；true 时计数排空的帧", async () => {
    const off = fakeHost();
    await drainAcpReplay(off.host, fakeAgent());
    expect(off.logs).toEqual([]);

    vi.useFakeTimers();
    const { host, state, logs } = fakeHost();
    const p = drainAcpReplay(host, fakeAgent({ replayOnLoad: true }));
    setTimeout(() => {
      state.frameSeq += 1; // 回放帧到达
    }, 100);
    await vi.advanceTimersByTimeAsync(700);
    await p;
    expect(logs.some((l) => l.includes("drained 1 replay frame(s)"))).toBe(true);
  });

  it("帧一直不停 → 到封顶后返回并标 (cap)", async () => {
    vi.useFakeTimers();
    const { host, state, logs } = fakeHost();
    const iv = setInterval(() => {
      state.frameSeq += 1;
    }, 100);
    const p = drainAcpReplay(host, fakeAgent({ replayOnLoad: true }));
    await vi.advanceTimersByTimeAsync(3200);
    clearInterval(iv);
    await p;
    expect(logs.some((l) => l.includes("(cap)"))).toBe(true);
  });
});

describe("重启 / 超时边界（不再吞连接级失败）", () => {
  it("AcpMethodError：从 error 帧构造，保留 code 与 message", () => {
    const e = new AcpMethodError({ code: -32602, message: "unknown model option" });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("AcpMethodError");
    expect(e.code).toBe(-32602);
    expect(e.message).toBe("-32602: unknown model option");
    // 对端没给数字 code 时仍是 AcpMethodError，但没有 code → 调用方不视作「明确拒绝」
    expect(new AcpMethodError({ message: "no code" }).code).toBeUndefined();
  });

  it("applyAcpModel：error 帧缺数字 code 时不降级（按连接级口径抛给上层）", async () => {
    const { host } = fakeHost();
    const p = applyAcpModel(host, fakeAgent({ model: "m" }), "s1", 1000);
    handleAcpFrame({ id: 1, error: { message: "no code" } }, host);
    await expect(p).rejects.toBeInstanceOf(AcpMethodError);
  });

  it("applyAcpModel：消息文本长得像 JSON-RPC error 的连接级故障也必须抛出（不再按文本判）", async () => {
    const { host } = fakeHost({
      write: () => {
        throw new Error('{"code":-32602,"message":"looks like rpc but is a transport failure"}');
      },
    });
    await expect(applyAcpModel(host, fakeAgent({ model: "m" }), "s1", 1000)).rejects.toThrow(
      /looks like rpc/,
    );
  });

  it("applyAcpModel：无进程这种连接级失败必须抛出，不再被当作模型不兼容吞掉", async () => {
    const noProc = fakeHost({ hasProcess: () => false });
    await expect(applyAcpModel(noProc.host, fakeAgent({ model: "m" }), "s1", 1000)).rejects.toThrow(
      "no acp process",
    );
  });

  it("applyAcpModel：超时必须抛出", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const p = applyAcpModel(host, fakeAgent({ model: "m" }), "s1", 50);
    const assertion = expect(p).rejects.toThrow(/timeout after 50ms/);
    await vi.advanceTimersByTimeAsync(60);
    await assertion;
  });

  it("session/prompt 的响应帧也记首帧（committed-only agent 不误报 -1）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000));
    const { host, turn } = fakeHost();
    beginAcpTurn(turn, "s1");
    expect(acpTurnFirstFrameMs(turn)).toBe(-1);
    host.pending.set(1, {
      resolve: () => undefined,
      reject: () => undefined,
      clear: () => undefined,
      method: "session/prompt",
    } as AcpPending);
    vi.setSystemTime(new Date(1_400));
    handleAcpFrame({ id: 1, result: {} }, host);
    expect(acpTurnFirstFrameMs(turn)).toBe(400);
  });

  it("clearAcpTurn 归零首帧与 startedAt（进程重建后不串回合）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(5_000));
    const { turn } = fakeHost();
    beginAcpTurn(turn, "s1");
    turn.firstFrameAt = 5_200;
    expect(acpTurnFirstFrameMs(turn)).toBe(200);
    clearAcpTurn(turn);
    expect(turn.startedAt).toBe(0);
    expect(turn.firstFrameAt).toBe(0);
    expect(turn.sessionId).toBeNull();
    expect(acpTurnFirstFrameMs(turn)).toBe(-1);
  });
});

describe("feedAcpStdout", () => {
  it("逐行解析 JSON，非 JSON 日志行与半截行都不抛", () => {
    const decoder = new LineDecoder();
    const frames: Record<string, any>[] = [];
    const onFrame = (f: Record<string, any>) => frames.push(f);
    feedAcpStdout(decoder, Buffer.from('not json\n{"id":1,"result":{}}'), onFrame);
    expect(frames).toEqual([]); // 第二行还没换行，留着与下一段拼
    feedAcpStdout(decoder, Buffer.from('\n{"id":2,"result":{}}\n'), onFrame);
    expect(frames).toEqual([
      { id: 1, result: {} },
      { id: 2, result: {} },
    ]);
  });
});

describe("writeRequestFrame（brain / worker 共用的写失败处理）", () => {
  function pendingEntry() {
    return {
      resolve: vi.fn(),
      reject: vi.fn(),
      clear: vi.fn(),
      method: "session/prompt",
    };
  }

  it("写成功：返回 true，pending 保留", () => {
    const pending = new Map<number, AcpPending>();
    const entry = pendingEntry();
    pending.set(1, entry);
    const proc = { write: vi.fn(() => true) };
    expect(writeRequestFrame(proc, { jsonrpc: "2.0", id: 1 }, pending)).toBe(true);
    expect(pending.get(1)).toBe(entry);
    expect(entry.reject).not.toHaveBeenCalled();
  });

  it("写失败：按 id 清 pending、清定时器、reject 带原始错误", () => {
    const pending = new Map<number, AcpPending>();
    const entry = pendingEntry();
    pending.set(1, entry);
    const proc = {
      write: vi.fn((_payload: unknown, onError: (error: Error) => void) => {
        onError(new Error("EPIPE"));
        return false;
      }),
    };
    expect(writeRequestFrame(proc, { jsonrpc: "2.0", id: 1 }, pending)).toBe(false);
    expect(pending.has(1)).toBe(false);
    expect(entry.clear).toHaveBeenCalledTimes(1);
    expect(entry.reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: "写入 ACP 帧失败：EPIPE" }),
    );
  });

  it("没有数字 id 的帧（反向请求应答）交给 onUnhandledError，不动 pending", () => {
    const pending = new Map<number, AcpPending>();
    const onUnhandledError = vi.fn();
    const proc = {
      write: vi.fn((_payload: unknown, onError: (error: Error) => void) => {
        onError(new Error("closed"));
        return false;
      }),
    };
    expect(writeRequestFrame(proc, { jsonrpc: "2.0", result: {} }, pending, onUnhandledError)).toBe(
      false,
    );
    expect(onUnhandledError).toHaveBeenCalledWith(expect.objectContaining({ message: "closed" }));
    expect(pending.size).toBe(0);
  });
});

describe("上下文用量（usage_update）", () => {
  const frame = (sessionId: string, update: unknown) => ({
    method: "session/update",
    params: { sessionId, update },
  });

  it("只认字段完整、上限大于 0 的用量", () => {
    expect(acpUsageOf({ used: 45_000, size: 200_000 })).toMatchObject({
      used: 45_000,
      size: 200_000,
    });
    expect(acpUsageOf({ used: 0, size: 200_000 })).toMatchObject({ used: 0 });
    for (const bad of [
      undefined,
      null,
      {},
      { used: 1 },
      { size: 1 },
      { used: -1, size: 10 },
      { used: 1, size: 0 },
      { used: "1", size: 10 },
      { used: 1, size: Number.NaN },
    ]) {
      expect(acpUsageOf(bad)).toBeNull();
    }
  });

  it("回合中：写入 lastUsage，并按 sessionId 交给 onUsage", () => {
    const seen: Array<[string, unknown]> = [];
    const { host, turn } = fakeHost({ onUsage: (sid, usage) => seen.push([sid, usage]) });
    beginAcpTurn(turn, "sid-1");
    handleAcpFrame(
      frame("sid-1", { sessionUpdate: "usage_update", used: 12_000, size: 200_000 }),
      host,
    );
    expect(turn.lastUsage).toMatchObject({ used: 12_000, size: 200_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toBe("sid-1");
  });

  it("回合外（warmup 建会话）：onUsage 照样收，不写回合", () => {
    const seen: Array<[string, unknown]> = [];
    const { host, turn } = fakeHost({ onUsage: (sid, usage) => seen.push([sid, usage]) });
    handleAcpFrame(
      frame("fresh", { sessionUpdate: "usage_update", used: 3_000, size: 8_000 }),
      host,
    );
    expect(seen).toEqual([["fresh", expect.objectContaining({ used: 3_000, size: 8_000 })]]);
    expect(turn.lastUsage).toBeNull();
  });

  it("另一个会话的帧不污染当前回合，但会话级照样记", () => {
    const seen: Array<[string, unknown]> = [];
    const { host, turn } = fakeHost({ onUsage: (sid) => seen.push([sid, null]) });
    beginAcpTurn(turn, "sid-1");
    handleAcpFrame(frame("sid-2", { sessionUpdate: "usage_update", used: 9, size: 10 }), host);
    expect(turn.lastUsage).toBeNull();
    expect(seen.map(([sid]) => sid)).toEqual(["sid-2"]);
  });

  it("畸形 payload 不抛，只记一条 warn", () => {
    const seen: unknown[] = [];
    const { host, logs } = fakeHost({ onUsage: (_sid, usage) => seen.push(usage) });
    expect(() =>
      handleAcpFrame(frame("sid-1", { sessionUpdate: "usage_update", used: "lots" }), host),
    ).not.toThrow();
    expect(seen).toHaveLength(0);
    expect(logs.some((line) => line.includes("usage_update"))).toBe(true);
  });

  it("onUsage 抛异常不影响后续帧", () => {
    const { host } = fakeHost({
      onUsage: () => {
        throw new Error("boom");
      },
    });
    expect(() =>
      handleAcpFrame(frame("sid-1", { sessionUpdate: "usage_update", used: 1, size: 2 }), host),
    ).not.toThrow();
  });
});

describe("promptAcp（用户主动中断：signal）", () => {
  const t = { idleMs: 20_000, idleCeilingMs: 100_000, firstFrameMs: 10_000, cancelMs: 5_000 };

  it("abort 立刻发 session/cancel 并立刻判停（不等 agent 回包）", async () => {
    const { host, written } = fakeHost();
    const ac = new AbortController();
    const p = promptAcp(host, { sessionId: "s", prompt: [] }, { ...t, signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ name: "TurnStoppedError" });
    ac.abort();
    expect(written.some((w) => w.method === "session/cancel")).toBe(true);
    await assertion; // 没有 resolve 也得到结果：停止不等回包
  });

  it("中断前已流出的正文随错误带出（交给上层决定发不发）", async () => {
    const { host } = fakeHost();
    const ac = new AbortController();
    beginAcpTurn(host.turn, "s"); // assembling 由 beginAcpTurn 初始化；没它时 chunk 无处可存
    const p = promptAcp(host, { sessionId: "s", prompt: [] }, { ...t, signal: ac.signal });
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "半截" } },
        },
      },
      host,
    );
    const assertion = expect(p).rejects.toMatchObject({ partial: "半截" });
    ac.abort();
    await assertion;
  });

  it("agent 一直不回包也不会等 cancelMs：abort 当刻就判停，且不重置进程", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const ac = new AbortController();
    const p = promptAcp(host, { sessionId: "s", prompt: [] }, { ...t, signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ name: "TurnStoppedError" });
    ac.abort();
    await assertion; // 一毫秒都不用等
  });

  it("没 abort 就正常回包，不受中断逻辑影响", async () => {
    const { host, pending } = fakeHost();
    const ac = new AbortController();
    const p = promptAcp(host, { sessionId: "s", prompt: [] }, { ...t, signal: ac.signal });
    pending.get(1)?.resolve({ stopReason: "end_turn" });
    await expect(p).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("isUserStop 只认 TurnStoppedError：普通超时不算用户中断", async () => {
    vi.useFakeTimers();
    const { host } = fakeHost();
    const p = promptAcp(host, { sessionId: "s", prompt: [] }, t);
    const assertion = expect(p).rejects.toSatisfy((e: unknown) => !isUserStop(e));
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  });
});

describe("空回合判定", () => {
  it("只有状态帧、无文本无工具调用 → 空回合", () => {
    const { host, turn } = fakeHost();
    beginAcpTurn(turn, "s");
    handleAcpFrame(
      {
        method: "session/update",
        params: { sessionId: "s", update: { sessionUpdate: "session_info_update" } },
      },
      host,
    );
    expect(acpTurnEmpty(turn, "s")).toBe(true);
  });

  it("有工具调用或有文本 → 不算空回合", () => {
    const { host, turn } = fakeHost();
    beginAcpTurn(turn, "s");
    handleAcpFrame(
      {
        method: "session/update",
        params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t1" } },
      },
      host,
    );
    expect(acpTurnEmpty(turn, "s")).toBe(false);

    const { host: h2, turn: t2 } = fakeHost();
    beginAcpTurn(t2, "s");
    handleAcpFrame(
      {
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "答" },
          },
        },
      },
      h2,
    );
    expect(acpTurnEmpty(t2, "s")).toBe(false);
  });

  it("acpStopReason 读取 result.stopReason，缺失返回 undefined", () => {
    expect(acpStopReason({ stopReason: "end_turn" })).toBe("end_turn");
    expect(acpStopReason(undefined)).toBeUndefined();
    expect(acpStopReason({})).toBeUndefined();
  });
});
