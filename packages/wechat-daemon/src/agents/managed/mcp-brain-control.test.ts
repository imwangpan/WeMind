import { describe, expect, it } from "vitest";

import { controlBrainEnabled, controlBrainServer } from "./mcp-brain.js";

describe("brain 控制 MCP 注入", () => {
  it("构建后的 CLI 入口：给 brain 一个 stdio proxy 条目", () => {
    const servers = controlBrainServer("/opt/wemind/dist/cli.js", {});
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatchObject({
      name: "wemind_control",
      command: process.execPath,
      env: [],
    });
    expect(servers[0]?.args).toEqual([
      expect.stringMatching(/dist[\\/]cli\.js$/),
      "control-mcp",
      "proxy",
    ]);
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
