import { describe, it, expect } from "vitest";

import { isRestoreTimeout } from "./worker-acp.js";

describe("isRestoreTimeout", () => {
  it("session/load|resume 超时 → true（只是慢，可以换连接重试）", () => {
    expect(isRestoreTimeout(new Error("session/load timeout after 120000ms"))).toBe(true);
    expect(isRestoreTimeout(new Error("session/resume timeout after 120000ms"))).toBe(true);
  });

  it("agent 明确不支持（-32601）不算超时", () => {
    expect(
      isRestoreTimeout(new Error('AcpMethodError: -32601: "Method not found": session/resume')),
    ).toBe(false);
  });

  it("其他错误不算超时", () => {
    expect(isRestoreTimeout(new Error("session/new returned no sessionId"))).toBe(false);
    expect(isRestoreTimeout(undefined)).toBe(false);
  });
});
