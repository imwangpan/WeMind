import path from "node:path";

import { describe, expect, it } from "vitest";

import { renderControlConfig } from "./cli-control-mcp.js";
import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";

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

  it("stdio 配置用 node + CLI 入口，不写 token", () => {
    const cliEntry = "C:/wemind/packages/wechat-daemon/dist/cli.js";
    const cfg = JSON.parse(
      renderControlConfig(runtime, "stdio", {
        nodePath: "C:/Program Files/nodejs/node.exe",
        cliEntry,
      }),
    );
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: "C:/Program Files/nodejs/node.exe",
      args: [path.resolve(cliEntry), "control-mcp", "proxy"],
    });
  });

  it("stdio 配置不需要 runtime（daemon 没跑也能打印）", () => {
    const cfg = JSON.parse(
      renderControlConfig(null, "stdio", { cliEntry: "C:/wemind/dist/cli.js" }),
    );
    expect(cfg.mcpServers.wemind_control.args).toEqual([
      path.resolve("C:/wemind/dist/cli.js"),
      "control-mcp",
      "proxy",
    ]);
  });

  it("拿不到 JS 入口时回落到 wemind 命令", () => {
    const cfg = JSON.parse(
      renderControlConfig(runtime, "stdio", { cliEntry: "C:/wemind/src/cli.ts" }),
    );
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: "wemind",
      args: ["control-mcp", "proxy"],
    });
  });
});
