import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ResolvedAgent } from "../brain-agents.js";

/**
 * Claude Code 副本：配置目录在 <副本>/claude（预设用 CLAUDE_CONFIG_DIR 指到目录本身），
 * MCP 走 ACP session/new|load 的 mcpServers（mcpDelivery=acp）——**不写** settings.json / mcp.json；
 * 目录取真实 ~/.claude.json（与 realHome 同级，预设 catalogFile="../.claude.json"）。
 * 模块级常量在 import 时解析，故先设环境再动态导入（同 cline.test.ts）。
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-managed-claude-"));
const realHome = path.join(root, "real-claude");
const dataDir = path.join(root, "data");
const brainCfg = path.join(dataDir, "brain-home", "claude");
const workerCfg = path.join(dataDir, "worker-home", "claude");
const realClaudeJson = path.join(root, ".claude.json");

const claudeJson = {
  mcpServers: {
    wechat: { command: "wemind-mcp" },
    // 改名后的同一条目：只按名字拦不住，必须按定义也拦（单实例收消息）
    "my-wechat": { command: "wemind-mcp" },
    "npx-wechat": { command: "npx", args: ["-y", "@wemind/wechat-mcp"] },
    demo: { command: "node", args: ["demo-server.js"], env: { DEMO: "1" } },
    off: { command: "x", disabled: true },
  },
};

beforeAll(() => {
  for (const d of ["skills", "agents", "commands"]) {
    fs.mkdirSync(path.join(realHome, d), { recursive: true });
    fs.writeFileSync(path.join(realHome, d, "sample.md"), `# ${d}\n`);
  }
  fs.writeFileSync(path.join(realHome, "CLAUDE.md"), "# memory\n");
  fs.writeFileSync(path.join(realHome, ".credentials.json"), JSON.stringify({ token: "x" }));
  fs.writeFileSync(realClaudeJson, JSON.stringify(claudeJson));

  process.env.WEMIND_BRAIN = "claude-code";
  process.env.WEMIND_WORKER_BRAIN = "claude-code";
  process.env.WEMIND_BRAIN_REAL_HOME = realHome;
  process.env.WECHAT_DATA_DIR = dataDir;
  process.env.WEMIND_HOME_MODE = "managed";
  delete process.env.WEMIND_BRAIN_INHERIT;
  delete process.env.WEMIND_MCP_CATALOG;
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.WEMIND_BRAIN;
  delete process.env.WEMIND_WORKER_BRAIN;
  delete process.env.WEMIND_BRAIN_REAL_HOME;
  delete process.env.WECHAT_DATA_DIR;
  delete process.env.WEMIND_HOME_MODE;
});

const readJson = (f: string): Record<string, any> => JSON.parse(fs.readFileSync(f, "utf-8"));

describe("brain 副本（Claude Code）", () => {
  it("CLAUDE.md/skills/agents/commands 与日常共用；OAuth 凭据进副本", async () => {
    const { ensureBrainHome } = await import("./mcp-brain.js");
    ensureBrainHome();

    expect(fs.readFileSync(path.join(brainCfg, "CLAUDE.md"), "utf-8")).toBe("# memory\n");
    for (const d of ["skills", "agents", "commands"]) {
      expect(fs.readFileSync(path.join(brainCfg, d, "sample.md"), "utf-8")).toBe(`# ${d}\n`);
    }
    expect(readJson(path.join(brainCfg, ".credentials.json"))).toEqual({ token: "x" });

    // 写入共享目录会落到真实目录（junction/symlink）
    const probe = path.join(brainCfg, "skills", "written-by-brain.md");
    fs.writeFileSync(probe, "x");
    expect(fs.existsSync(path.join(realHome, "skills", "written-by-brain.md"))).toBe(true);
    fs.rmSync(probe, { force: true });
    fs.rmSync(path.join(realHome, "skills", "written-by-brain.md"), { force: true });
  });

  it("ACP MCP 投递：不写 settings.json / mcp.json；catalog 来自真实 ~/.claude.json，wechat 被拒", async () => {
    const { ensureBrainHome, addMcp, catalogNames, activeMcpServers } =
      await import("./mcp-brain.js");
    ensureBrainHome();

    expect(fs.existsSync(path.join(brainCfg, "settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(brainCfg, "settings", "mcp.json"))).toBe(false);

    expect(catalogNames()).toContain("demo");
    expect(catalogNames()).not.toContain("wechat");
    expect(catalogNames()).not.toContain("my-wechat");
    expect(catalogNames()).not.toContain("npx-wechat");
    const denied = addMcp("wechat");
    expect(denied.text).toMatch(/不允许加载/);
    expect(denied.ok).toBe(false);
    expect(addMcp("my-wechat")).toMatchObject({ ok: false, changed: false });
    expect(addMcp("npx-wechat")).toMatchObject({ ok: false, changed: false });
    const added = addMcp("demo");
    expect(added.text).toMatch(/已加载 MCP「demo」/);
    expect(added).toMatchObject({ ok: true, changed: true });
    expect(addMcp("demo")).toMatchObject({ ok: true, changed: false }); // 已在激活集：不必重启

    // 激活集 → ACP 声明（不落盘）；本用例只关心 catalog，关掉 brain 控制 MCP 自动注入。
    process.env.WEMIND_CONTROL_BRAIN = "0";
    expect(activeMcpServers()).toEqual([
      {
        name: "demo",
        command: "node",
        args: ["demo-server.js"],
        env: [{ name: "DEMO", value: "1" }],
      },
    ]);
    expect(fs.existsSync(path.join(brainCfg, "settings", "mcp.json"))).toBe(false);

    // 热切换期间槽位仍是旧大脑：显式传目标 agent 时，catalog 必须来自它，而不是 getAgent("brain")。
    const otherHome = path.join(root, "other-home");
    fs.mkdirSync(otherHome, { recursive: true });
    fs.writeFileSync(
      path.join(otherHome, ".claude.json"),
      JSON.stringify({ mcpServers: { demo: { command: "other-server" } } }),
    );
    const other = {
      realHome: otherHome,
      catalogFile: ".claude.json",
      mcpFormat: "mcpServers",
      acpMcpServers: true,
      mcpDelivery: "acp",
    } as ResolvedAgent;
    expect(activeMcpServers(other)).toEqual([
      { name: "demo", command: "other-server", args: [], env: [] },
    ]);
    delete process.env.WEMIND_CONTROL_BRAIN;
  });
});

describe("worker 副本（Claude Code）", () => {
  it("全量 MCP（除 wechat / disabled）走 ACP；记忆共享", async () => {
    const { ensureWorkerHome, workerMcpServers } = await import("./mcp-worker.js");
    ensureWorkerHome();

    expect(workerMcpServers().map((s: any) => s.name)).toEqual(["demo"]);
    expect(fs.readFileSync(path.join(workerCfg, "skills", "sample.md"), "utf-8")).toBe(
      "# skills\n",
    );
    expect(fs.existsSync(path.join(workerCfg, "settings.json"))).toBe(false);
    expect(fs.existsSync(path.join(workerCfg, "settings", "mcp.json"))).toBe(false);
  });
});
