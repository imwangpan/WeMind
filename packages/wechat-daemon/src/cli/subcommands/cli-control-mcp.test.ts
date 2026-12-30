import path from "node:path";

import { describe, expect, it } from "vitest";

import { cmdControlMcp, renderControlConfig, renderControlStatus } from "./cli-control-mcp.js";
import { hubProxyContext } from "../../control-mcp/client/hub-proxy.js";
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

  it("HTTP 可按 Agent 的 mcpHttpType 输出 type", () => {
    const cfg = JSON.parse(renderControlConfig(runtime, "http", { httpType: "remote" }));
    expect(cfg.mcpServers.wemind_control.type).toBe("remote");
  });

  it("print-config --agent 只能和 --http 一起用，未知 Agent 报错", async () => {
    await expect(cmdControlMcp(["print-config", "--stdio", "--agent", "cline"])).rejects.toThrow(
      /只能和 --http 一起用/,
    );
    await expect(
      cmdControlMcp(["print-config", "--http", "--agent", "definitely-not-an-agent"]),
    ).rejects.toThrow(/未知 Agent/);
  });

  it("关闭 Bearer 时不输出 Authorization", () => {
    const cfg = JSON.parse(renderControlConfig({ ...runtime, auth: false }, "http"));
    expect(cfg.mcpServers.wemind_control.headers).toBeUndefined();
  });

  it("stdio 配置用 node + CLI 入口，固定 proxy 命令且不写 token/账号/角色", () => {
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
    expect(cfg.mcpServers.wemind_control).toEqual({
      command: stableExecPath(process.execPath),
      args: [path.resolve("C:/wemind/dist/cli.js"), "control-mcp", "proxy"],
    });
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

describe("control-mcp 旧参数提示", () => {
  it("proxy 不再接受 --key/--source", async () => {
    await expect(cmdControlMcp(["proxy", "--key", "account-b"])).rejects.toThrow(
      /旧版 --key\/--source/,
    );
    await expect(cmdControlMcp(["proxy", "--source", "brain"])).rejects.toThrow(
      /旧版 --key\/--source/,
    );
  });

  it("print-config 与 install 遇到旧参数直接提示重装", async () => {
    await expect(cmdControlMcp(["print-config", "--key", "account-b"])).rejects.toThrow(
      /wemind control-mcp install --agent/,
    );
    await expect(cmdControlMcp(["install", "--agent", "pi", "--source", "brain"])).rejects.toThrow(
      /旧版 --key\/--source/,
    );
  });
});

describe("control-mcp status 文案", () => {
  const base = {
    agent: "pi",
    file: "C:/agent/mcp.json",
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

describe("stdio proxy 身份来自环境变量", () => {
  it("外部客户端没有固定账号和角色", () => {
    expect(hubProxyContext({})).toMatchObject({ source: "external" });
    expect(hubProxyContext({}).account).toBeUndefined();
  });

  it("brain/worker 使用注入的固定账号", () => {
    expect(
      hubProxyContext({
        WEMIND_CONTROL_ROLE: "worker",
        WEMIND_CONTROL_ACCOUNT: "account-b",
        WEMIND_TASK_ID: "9",
      }),
    ).toMatchObject({ source: "worker", account: "account-b", taskId: 9 });
    expect(
      hubProxyContext({ WEMIND_CONTROL_ROLE: "brain", WEMIND_CONTROL_ACCOUNT: "account-a" }),
    ).toMatchObject({ source: "brain", account: "account-a" });
  });

  it("brain/worker 缺固定账号时直接报错，避免误操作默认账号", () => {
    expect(() => hubProxyContext({ WEMIND_CONTROL_ROLE: "brain" })).toThrow(
      /WEMIND_CONTROL_ACCOUNT/,
    );
    expect(() => hubProxyContext({ WEMIND_CONTROL_ROLE: "worker" })).toThrow(
      /WEMIND_CONTROL_ACCOUNT/,
    );
  });

  it("未知角色按外部客户端处理", () => {
    expect(hubProxyContext({ WEMIND_CONTROL_ROLE: "nonsense" })).toMatchObject({
      source: "external",
    });
  });

  it("external 不继承残留的账号、任务变量和数据目录", () => {
    const ctx = hubProxyContext({
      WEMIND_CONTROL_ROLE: "external",
      WEMIND_CONTROL_ACCOUNT: "account-b",
      WEMIND_TASK_ID: "9",
      WECHAT_DATA_DIR: "C:/custom-data",
    });
    expect(ctx.source).toBe("external");
    expect(ctx.account).toBeUndefined();
    expect(ctx.taskId).toBeUndefined();
    expect(ctx.dataDir).toBeUndefined();
  });

  it("worker 透传数据目录，brain 也保留数据目录", () => {
    expect(
      hubProxyContext({
        WEMIND_CONTROL_ROLE: "worker",
        WEMIND_CONTROL_ACCOUNT: "account-b",
        WEMIND_TASK_ID: "9",
        WECHAT_DATA_DIR: "C:/custom-data",
      }),
    ).toMatchObject({
      source: "worker",
      account: "account-b",
      taskId: 9,
      dataDir: "C:/custom-data",
    });
    expect(
      hubProxyContext({
        WEMIND_CONTROL_ROLE: "brain",
        WEMIND_CONTROL_ACCOUNT: "account-a",
        WEMIND_TASK_ID: "9",
        WECHAT_DATA_DIR: "C:/custom-data",
      }),
    ).toMatchObject({
      source: "brain",
      account: "account-a",
      dataDir: "C:/custom-data",
    });
    expect(
      hubProxyContext({
        WEMIND_CONTROL_ROLE: "brain",
        WEMIND_CONTROL_ACCOUNT: "account-a",
        WEMIND_TASK_ID: "9",
      }).taskId,
    ).toBeUndefined();
  });
});
