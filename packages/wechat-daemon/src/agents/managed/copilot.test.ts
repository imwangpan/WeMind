import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";

// 这些用例只验证“激活集”写入；控制 MCP 默认注入由 mcp-brain-control.test.ts 覆盖。
beforeEach(() => {
  process.env.WEMIND_CONTROL_BRAIN = "0";
});
afterAll(() => {
  delete process.env.WEMIND_CONTROL_BRAIN;
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-managed-copilot-"));
const realHome = path.join(root, "real-copilot");
const dataDir = path.join(root, "data");
const brainHome = path.join(dataDir, "brain-home");
const workerHome = path.join(dataDir, "worker-home");
const sampleServerName = "sample";
const mcpConfig = {
  mcpServers: {
    wechat: { type: "local", command: "wemind-mcp" },
    "renamed-wechat": {
      type: "local",
      command: "npx",
      args: ["-y", "@wemind/wechat-mcp"],
    },
    [sampleServerName]: {
      type: "local",
      command: "node",
      args: ["demo-server.js"],
      env: { DEMO: "1" },
    },
  },
};

beforeAll(() => {
  fs.mkdirSync(path.join(realHome, "skills"), { recursive: true });
  fs.writeFileSync(path.join(realHome, "skills", "sample.md"), "# skill\n");
  fs.writeFileSync(path.join(realHome, "copilot-instructions.md"), "# instructions\n");
  fs.writeFileSync(path.join(realHome, "config.json"), JSON.stringify({ loggedInUsers: [] }));
  fs.writeFileSync(path.join(realHome, "mcp-config.json"), JSON.stringify(mcpConfig));

  process.env.WEMIND_BRAIN = "copilot";
  process.env.WEMIND_WORKER_BRAIN = "copilot";
  process.env.WEMIND_BRAIN_REAL_HOME = realHome;
  process.env.WECHAT_DATA_DIR = dataDir;
  process.env.WEMIND_HOME_MODE = "managed";
  delete process.env.WEMIND_MCP_CATALOG;
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.WEMIND_BRAIN;
  delete process.env.WEMIND_WORKER_BRAIN;
  delete process.env.WEMIND_BRAIN_REAL_HOME;
  delete process.env.WECHAT_DATA_DIR;
  delete process.env.WEMIND_HOME_MODE;
  delete process.env.WEMIND_MCP_CATALOG;
});

describe("Copilot 副本", () => {
  it("隔离 COPILOT_HOME，只同步登录配置与用户指令/技能", async () => {
    const { ensureBrainHome } = await import("./mcp-brain.js");
    ensureBrainHome();

    expect(fs.readFileSync(path.join(brainHome, "config.json"), "utf-8")).toBe(
      JSON.stringify({ loggedInUsers: [] }),
    );
    expect(fs.readFileSync(path.join(brainHome, "copilot-instructions.md"), "utf-8")).toBe(
      "# instructions\n",
    );
    expect(fs.readFileSync(path.join(brainHome, "skills", "sample.md"), "utf-8")).toBe("# skill\n");
    // MCP 只读 mcp-config.json → 副本必须自带该文件；brain 默认激活集为空
    expect(JSON.parse(fs.readFileSync(path.join(brainHome, "mcp-config.json"), "utf-8"))).toEqual({
      mcpServers: {},
    });
  });

  it("MCP catalog 从 mcp-config.json 读取，副本按激活集写入并排除 wechat", async () => {
    const { addMcp, catalogNames, ensureBrainHome } = await import("./mcp-brain.js");
    const { resolveAgent } = await import("../brain-agents.js");
    const agent = resolveAgent();
    const rt = ensureBrainHome();

    expect(catalogNames()).toEqual([sampleServerName]);
    expect(addMcp("renamed-wechat")).toMatchObject({ ok: false, changed: false });
    expect(addMcp(sampleServerName)).toMatchObject({ ok: true, changed: true });
    expect(
      JSON.parse(fs.readFileSync(path.join(rt.configDir, "mcp-config.json"), "utf-8")),
    ).toEqual({
      mcpServers: {
        [sampleServerName]: {
          type: "local",
          command: "node",
          args: ["demo-server.js"],
          env: { DEMO: "1" },
        },
      },
    });

    const { ensureWorkerHome } = await import("./mcp-worker.js");
    ensureWorkerHome(agent);
    expect(fs.readFileSync(path.join(workerHome, "config.json"), "utf-8")).toBe(
      JSON.stringify({ loggedInUsers: [] }),
    );
    const workerMcp = JSON.parse(
      fs.readFileSync(path.join(workerHome, "mcp-config.json"), "utf-8"),
    ) as { mcpServers: Record<string, { args?: string[]; [key: string]: unknown }> };
    expect(workerMcp.mcpServers[sampleServerName]).toEqual({
      type: "local",
      command: "node",
      args: ["demo-server.js"],
      env: { DEMO: "1" },
    });
    const control = workerMcp.mcpServers.wemind_control as {
      args?: string[];
      env?: Record<string, string>;
    };
    expect(control.args?.slice(-2)).toEqual(["control-mcp", "proxy"]);
    expect(control.env?.WEMIND_CONTROL_ROLE).toBe("worker");
    expect(control.env?.WEMIND_CONTROL_ACCOUNT).toBe("data");
  });
});
