import { describe, expect, it } from "vitest";

import { stableExecPath } from "../../shared/launcher-env.js";
import {
  applyBrainCopy,
  controlBrainConfigEntry,
  controlBrainEnabled,
  controlBrainServer,
} from "./mcp-brain.js";
import {
  workerControlConfigEntry,
  workerControlServer,
  workerSessionMcpServers,
} from "./mcp-worker.js";

describe("brain 控制 MCP 注入", () => {
  it("构建后的 CLI 入口：给 brain 一个 stdio proxy 条目", () => {
    const servers = controlBrainServer("/opt/wemind/dist/cli.js", {}, "acct-1");
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      name: "wemind_control",
      command: stableExecPath(process.execPath),
    });
    expect(servers[0]?.args).toEqual([
      expect.stringMatching(/dist[\\/]cli\.js$/),
      "control-mcp",
      "proxy",
    ]);
    expect(servers[0]?.env).toEqual(
      expect.arrayContaining([
        { name: "WEMIND_CONTROL_ROLE", value: "brain" },
        { name: "WEMIND_CONTROL_ACCOUNT", value: "acct-1" },
      ]),
    );
  });

  it("WEMIND_CONTROL_BRAIN=0 / WEMIND_CONTROL_MCP=0 时关闭", () => {
    expect(controlBrainEnabled({ WEMIND_CONTROL_BRAIN: "0" })).toBe(false);
    expect(controlBrainEnabled({ WEMIND_CONTROL_MCP: "off" })).toBe(false);
    expect(controlBrainEnabled({})).toBe(true);
    expect(controlBrainServer("/opt/wemind/dist/cli.js", { WEMIND_CONTROL_BRAIN: "0" })).toEqual(
      [],
    );
  });

  it("开发态 .ts 入口不注入（没有可执行的 CLI 文件）", () => {
    expect(controlBrainServer("/repo/packages/wechat-daemon/src/cli.ts", {})).toEqual([]);
    expect(controlBrainServer("", {})).toEqual([]);
  });

  it("config 条目与 ACP 条目同源，并带上自定义根目录 env", () => {
    const entry = controlBrainConfigEntry(
      "/opt/wemind/dist/cli.js",
      {
        WEMIND_HOME: "C:/custom-home",
        WECHAT_DATA_DIR: "C:/custom-data",
        WEMIND_CONTROL_RUNTIME: "C:/custom-data/control-mcp.json",
      },
      "acct-1",
    );
    expect(entry?.name).toBe("wemind_control");
    expect(entry?.definition.command).toBe(stableExecPath(process.execPath));
    expect(entry?.definition.args).toEqual([
      expect.stringMatching(/dist[\\/]cli\.js$/),
      "control-mcp",
      "proxy",
    ]);
    expect(entry?.definition.env).toEqual({
      WEMIND_HOME: "C:/custom-home",
      WECHAT_DATA_DIR: "C:/custom-data",
      WEMIND_CONTROL_ROLE: "brain",
      WEMIND_CONTROL_ACCOUNT: "acct-1",
    });
  });
});

describe("worker 控制 MCP 注入", () => {
  it("构建后的 CLI 入口：给 worker 一个只读 + inject 的 stdio proxy 条目", () => {
    const server = workerControlServer("/opt/wemind/dist/cli.js", {}, "acct-1", 9);
    expect(server).toMatchObject({
      name: "wemind_control",
      command: stableExecPath(process.execPath),
    });
    expect(server?.env).toEqual(
      expect.arrayContaining([
        { name: "WEMIND_CONTROL_ROLE", value: "worker" },
        { name: "WEMIND_CONTROL_ACCOUNT", value: "acct-1" },
        { name: "WEMIND_TASK_ID", value: "9" },
      ]),
    );
    expect(server?.args).toEqual([
      expect.stringMatching(/dist[\\/]cli\.js$/),
      "control-mcp",
      "proxy",
    ]);
  });

  it("WEMIND_CONTROL_WORKER=0 / WEMIND_CONTROL_MCP=0 时关闭", () => {
    expect(workerControlServer("/opt/wemind/dist/cli.js", { WEMIND_CONTROL_WORKER: "0" })).toBe(
      undefined,
    );
    expect(workerControlServer("/opt/wemind/dist/cli.js", { WEMIND_CONTROL_MCP: "off" })).toBe(
      undefined,
    );
  });

  it("配置文件型 worker 不在 ACP 里重复追加；条目里带 worker 角色", () => {
    const entry = workerControlConfigEntry("/opt/wemind/dist/cli.js", {}, "acct-1");
    expect(entry?.definition.args).toEqual([
      expect.stringMatching(/dist[\\/]cli\.js$/),
      "control-mcp",
      "proxy",
    ]);
    expect(entry?.definition.env).toMatchObject({
      WEMIND_CONTROL_ROLE: "worker",
      WEMIND_CONTROL_ACCOUNT: "acct-1",
    });

    const servers = workerSessionMcpServers(
      { name: "pi", mcpDelivery: "config" } as never,
      { mode: "managed", configDir: "/tmp/pi", home: "/tmp" } as never,
      "/tmp",
    );
    expect(servers).toEqual([]);
  });
});

describe("managed config 副本追加控制 MCP", () => {
  it("把 wemind_control 写进 config 型 Agent 的副本，关闭时移除", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-brain-config-copy-"));
    const target = path.join(dir, "brain-home", "pi");
    fs.mkdirSync(target, { recursive: true });
    const ag = {
      name: "pi",
      realHome: path.join(dir, "real-pi"),
      configSubdir: "pi",
      mcpConfigFile: "mcp.json",
      mcpFormat: "jsonMcpServers",
      mcpDelivery: "config",
    } as never;
    const rt = {
      role: "brain",
      mode: "managed",
      home: path.join(dir, "brain-home"),
      configDir: target,
      cwd: dir,
      mediaDir: dir,
      overlay: {},
    } as never;
    const prev = process.env.WEMIND_CONTROL_BRAIN;
    delete process.env.WEMIND_CONTROL_BRAIN;
    try {
      applyBrainCopy(ag, rt, dir);
      const written = JSON.parse(fs.readFileSync(path.join(target, "mcp.json"), "utf-8"));
      expect(written.mcpServers.wemind_control).toBeTruthy();

      process.env.WEMIND_CONTROL_BRAIN = "0";
      applyBrainCopy(ag, rt, dir);
      const off = JSON.parse(fs.readFileSync(path.join(target, "mcp.json"), "utf-8"));
      expect(off.mcpServers.wemind_control).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.WEMIND_CONTROL_BRAIN;
      else process.env.WEMIND_CONTROL_BRAIN = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("activeMcpServers 自动注入", () => {
  it("direct 且 Agent 接受 ACP MCP 时追加 wemind_control", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { activeMcpServers } = await import("./mcp-brain.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-brain-control-"));
    const prev = process.env.WEMIND_CONTROL_BRAIN;
    const prevMcp = process.env.WEMIND_CONTROL_MCP;
    delete process.env.WEMIND_CONTROL_BRAIN;
    delete process.env.WEMIND_CONTROL_MCP;
    try {
      const ag = {
        name: "kiro",
        acpMcpServers: true,
        mcpDelivery: "acp",
        mcpFormat: "mcpServers",
        realHome: dir,
      };
      const out = activeMcpServers(ag as never, { mode: "direct" } as never, dir);
      expect(out.map((s) => s.name)).toContain("wemind_control");
    } finally {
      if (prev === undefined) delete process.env.WEMIND_CONTROL_BRAIN;
      else process.env.WEMIND_CONTROL_BRAIN = prev;
      if (prevMcp === undefined) delete process.env.WEMIND_CONTROL_MCP;
      else process.env.WEMIND_CONTROL_MCP = prevMcp;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
