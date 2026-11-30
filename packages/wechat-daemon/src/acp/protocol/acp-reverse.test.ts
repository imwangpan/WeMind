import { describe, it, expect, afterEach, vi } from "vitest";

import { handleReverseRequest } from "./acp-reverse.js";

function capture() {
  const written: Array<Record<string, any>> = [];
  const logs: string[] = [];
  return {
    written,
    logs,
    write: (payload: Record<string, any>) => written.push(payload),
    log: (message: string) => logs.push(message),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("handleReverseRequest（brain / worker / brain check 共用）", () => {
  it("权限请求默认放行（微信侧 yolo，无人值守）", () => {
    const c = capture();
    handleReverseRequest(
      {
        id: 7,
        method: "session/request_permission",
        params: { options: [{ kind: "allow_once", optionId: "ok" }] },
      },
      c.write,
      c.log,
    );

    expect(c.written).toEqual([
      {
        jsonrpc: "2.0",
        id: 7,
        result: { outcome: { outcome: "selected", optionId: "ok" } },
      },
    ]);
    expect(c.logs).toContain("permission allowed");
  });

  it("只选 agent 明确提供的 allow 选项", () => {
    const c = capture();
    handleReverseRequest(
      {
        id: 8,
        method: "session/request_permission",
        params: {
          options: [
            { kind: "reject_once", optionId: "no" },
            { kind: "allow_always", optionId: "yes" },
          ],
        },
      },
      c.write,
      c.log,
    );

    expect(c.written[0].result).toEqual({
      outcome: { outcome: "selected", optionId: "yes" },
    });
    expect(c.logs).toContain("permission allowed");
  });

  it("同时有 allow_always 和 allow_once 时优先 allow_once", () => {
    const c = capture();
    handleReverseRequest(
      {
        id: 8,
        method: "session/request_permission",
        params: {
          options: [
            { kind: "allow_always", optionId: "always" },
            { kind: "allow_once", optionId: "once" },
          ],
        },
      },
      c.write,
      c.log,
    );

    expect(c.written[0].result).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });
  });

  it("WEMIND_ACP_AUTO_ALLOW=0 时恢复逐次拒绝", () => {
    vi.stubEnv("WEMIND_ACP_AUTO_ALLOW", "0");
    const c = capture();
    handleReverseRequest(
      {
        id: 9,
        method: "session/request_permission",
        params: { options: [{ kind: "allow_once", optionId: "ok" }] },
      },
      c.write,
      c.log,
    );

    expect(c.written[0].result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(c.logs).toContain("permission rejected");
  });

  it("选项里没有 allow 时仍然拒绝", () => {
    const c = capture();
    handleReverseRequest(
      {
        id: 9,
        method: "session/request_permission",
        params: { options: [{ kind: "reject_once", optionId: "no" }] },
      },
      c.write,
    );

    expect(c.written[0].result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("未知反向请求回 -32601，不静默挂起", () => {
    const c = capture();
    handleReverseRequest({ id: 10, method: "fs/read_text_file", params: {} }, c.write, c.log);

    expect(c.written).toEqual([
      {
        jsonrpc: "2.0",
        id: 10,
        error: { code: -32601, message: "method not supported" },
      },
    ]);
    expect(c.logs[0]).toContain("fs/read_text_file");
  });

  it("allow 选项缺 optionId 时回 cancelled 并告警（不回非法 selected）", () => {
    const c = capture();
    handleReverseRequest(
      {
        id: 11,
        method: "session/request_permission",
        params: { options: [{ kind: "allow_once" }] },
      },
      c.write,
      c.log,
    );
    expect(c.written[0].result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(c.logs.join("\n")).toContain("optionId");
  });

  it("WEMIND_ACP_AUTO_ALLOW 是空白串时仍按默认 yolo", () => {
    vi.stubEnv("WEMIND_ACP_AUTO_ALLOW", "   ");
    const c = capture();
    handleReverseRequest(
      {
        id: 12,
        method: "session/request_permission",
        params: { options: [{ kind: "allow_once", optionId: "ok" }] },
      },
      c.write,
      c.log,
    );
    expect(c.written[0].result).toEqual({ outcome: { outcome: "selected", optionId: "ok" } });
  });
});
