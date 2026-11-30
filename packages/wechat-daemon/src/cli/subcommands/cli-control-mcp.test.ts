import { describe, expect, it } from "vitest";

import { renderControlConfig } from "./cli-control-mcp.js";
import type { ControlRuntime } from "../../control-mcp/runtime.js";

const runtime: ControlRuntime = {
  protocol: 1,
  pid: 123,
  url: "http://127.0.0.1:54321/mcp",
  token: "secret",
  auth: true,
  version: "9.9.9",
  startedAt: 1,
};

describe("control-mcp print-config", () => {
  it("HTTP 配置带 token", () => {
    const cfg = JSON.parse(renderControlConfig(runtime, "http"));
    expect(cfg.mcpServers.wemind_control).toEqual({
      type: "http",
      url: "http://127.0.0.1:54321/mcp",
      headers: { Authorization: "Bearer secret" },
    });
  });

  it("关闭 Bearer 时不输出 Authorization", () => {
    const cfg = JSON.parse(renderControlConfig({ ...runtime, auth: false }, "http"));
    expect(cfg.mcpServers.wemind_control.headers).toBeUndefined();
  });

  it("stdio 配置用 bridge，不写 token", () => {
    const cfg = JSON.parse(renderControlConfig(runtime, "stdio"));
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: "npx",
      args: ["-y", "@wemind/control-mcp"],
    });
  });
});
