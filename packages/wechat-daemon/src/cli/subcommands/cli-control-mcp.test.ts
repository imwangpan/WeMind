import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  cmdControlMcp,
  controlDataDir,
  controlProxyEnv,
  renderControlConfig,
  renderControlStatus,
  resolveProxySource,
} from "./cli-control-mcp.js";
import { CONTROL_HUB_GUIDE } from "../../control-mcp/shared/instructions.js";
import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";
import { stableExecPath } from "../../shared/launcher-env.js";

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
      command: stableExecPath("C:/Program Files/nodejs/node.exe"),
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

  it("stdio 配置带上 --key，避免客户端退回默认账号", () => {
    const cfg = JSON.parse(
      renderControlConfig(null, "stdio", {
        cliEntry: "C:/wemind/dist/cli.js",
        accountKey: "account-b",
      }),
    );
    expect(cfg.mcpServers.wemind_control.args).toEqual([
      path.resolve("C:/wemind/dist/cli.js"),
      "control-mcp",
      "proxy",
      "--key",
      "account-b",
    ]);
  });

  it("stdio 配置带上自定义数据目录和 runtime 路径", () => {
    const cfg = JSON.parse(
      renderControlConfig(null, "stdio", {
        cliEntry: "C:/wemind/dist/cli.js",
        env: {
          WEMIND_HOME: "C:/wemind/home",
          WECHAT_DATA_DIR: "C:/wemind/data",
          WEMIND_CONTROL_RUNTIME: "C:/wemind/runtime.json",
        },
      }),
    );
    expect(cfg.mcpServers.wemind_control.env).toEqual({
      WEMIND_HOME: "C:/wemind/home",
      WECHAT_DATA_DIR: "C:/wemind/data",
      WEMIND_CONTROL_RUNTIME: "C:/wemind/runtime.json",
    });
  });

  it("显式 WECHAT_DATA_DIR 优先于 --key 的账号目录", () => {
    expect(controlDataDir("account-b", { WECHAT_DATA_DIR: "C:/wemind/data" })).toBe(
      "C:/wemind/data",
    );
    expect(controlDataDir(undefined, {})).toBeUndefined();
  });

  it("stdio env 带上自定义根目录、数据目录与 runtime 路径", () => {
    expect(
      controlProxyEnv({
        WEMIND_HOME: "C:/wemind/home",
        WECHAT_DATA_DIR: "C:/wemind/data",
        WEMIND_CONTROL_RUNTIME: "C:/wemind/runtime.json",
      }),
    ).toEqual({
      WEMIND_HOME: "C:/wemind/home",
      WECHAT_DATA_DIR: "C:/wemind/data",
      WEMIND_CONTROL_RUNTIME: "C:/wemind/runtime.json",
    });
    expect(controlProxyEnv({})).toBeUndefined();
  });

  it("源码 .ts 入口映射到同包的 dist/cli.js，而不是退回全局 wemind", () => {
    const dist = path.resolve("C:/wemind/packages/wechat-daemon/dist/cli.js");
    const cfg = JSON.parse(
      renderControlConfig(runtime, "stdio", {
        cliEntry: "C:/wemind/packages/wechat-daemon/src/cli.ts",
      }),
    );
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: stableExecPath(process.execPath),
      args: [dist, "control-mcp", "proxy"],
    });
  });

  it("入口不是 JS 且无法映射时仍回落到 wemind 命令", () => {
    const cfg = JSON.parse(
      renderControlConfig(runtime, "stdio", { cliEntry: "/opt/wemind/bin/wemind" }),
    );
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: "wemind",
      args: ["control-mcp", "proxy"],
    });
  });

  it("instructions 打印多账号 hub 说明", async () => {
    await expect(cmdControlMcp(["instructions"])).resolves.toBe(CONTROL_HUB_GUIDE);
  });
});

describe("control-mcp status 文案", () => {
  const base = {
    agent: "pi",
    file: "C:/agent/mcp.json",
    key: "default",
    entry: {
      name: "wemind_control",
      definition: { type: "http", url: "http://127.0.0.1:8777/mcp" },
    },
    changed: false,
    installed: true,
    matches: true,
    dryRun: false,
  };

  it("已安装且与当前定义一致", () => {
    expect(renderControlStatus(base)).toContain("已安装：");
    expect(renderControlStatus(base)).not.toContain("过期");
  });

  it("已安装但配置不一致时提示已过期", () => {
    const text = renderControlStatus({ ...base, changed: true, matches: false });
    expect(text).toContain("已安装但已过期：");
    expect(text).toContain("重新运行 wemind control-mcp install");
  });

  it("未安装时只提示未安装", () => {
    expect(renderControlStatus({ ...base, installed: false, changed: true, matches: false })).toBe(
      "未安装：C:/agent/mcp.json",
    );
  });
});

describe("control-mcp proxy 角色", () => {
  it("环境里的 WEMIND_CONTROL_ROLE 优先于存量配置的 --source", () => {
    expect(resolveProxySource("brain", { WEMIND_CONTROL_ROLE: "worker" })).toBe("worker");
    expect(resolveProxySource("worker", { WEMIND_CONTROL_ROLE: "brain" })).toBe("brain");
    expect(resolveProxySource("brain", {})).toBe("brain");
    expect(resolveProxySource("brain", { WEMIND_CONTROL_ROLE: "nonsense" })).toBe("brain");
  });
});
