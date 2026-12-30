import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedAgent } from "../brain-agents.js";
import type { AgentRuntime } from "../config/runtime.js";
import {
  configDirectControlHint,
  controlToolsAvailability,
  mediaReplyHint,
} from "./control-availability.js";

const dirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-avail-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.WEMIND_CONTROL_BRAIN;
  delete process.env.WEMIND_CONTROL_WORKER;
  delete process.env.WEMIND_CONTROL_MCP;
});

function agent(over: Partial<ResolvedAgent> = {}): ResolvedAgent {
  return {
    name: "test-agent",
    mcpConfigFile: "settings/mcp.json",
    mcpFormat: "mcpServers",
    acpMcpServers: false,
    mcpDelivery: "config",
    ...over,
  } as unknown as ResolvedAgent;
}

function writeControlEntry(configDir: string, disabled = false): void {
  const file = path.join(configDir, "settings/mcp.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        wemind_control: {
          command: "node",
          args: ["cli.js"],
          ...(disabled ? { disabled: true } : {}),
        },
      },
    }),
  );
}

const runtime = (mode: "managed" | "direct", configDir: string): AgentRuntime =>
  ({ mode, configDir }) as AgentRuntime;

describe("controlToolsAvailability", () => {
  it("ACP 投递直接可用；角色开关关闭时 disabled", () => {
    process.env.WEMIND_CONTROL_BRAIN = "1";
    const acp = controlToolsAvailability(
      "brain",
      agent({ acpMcpServers: true }),
      runtime("managed", tmpDir()),
    );
    expect(acp).toMatchObject({ available: true, via: "acp", reason: "acp-session" });

    process.env.WEMIND_CONTROL_BRAIN = "0";
    expect(
      controlToolsAvailability(
        "brain",
        agent({ acpMcpServers: true }),
        runtime("managed", tmpDir()),
      ),
    ).toMatchObject({ available: false, via: "none", reason: "disabled" });
  });

  it("配置型 managed 看副本条目；无条目/条目 disabled 不可用", () => {
    process.env.WEMIND_CONTROL_WORKER = "1";
    const dir = tmpDir();
    writeControlEntry(dir);
    expect(controlToolsAvailability("worker", agent(), runtime("managed", dir))).toMatchObject({
      available: true,
      via: "config-managed",
      reason: "managed-config",
    });

    const disabledDir = tmpDir();
    writeControlEntry(disabledDir, true);
    expect(
      controlToolsAvailability("worker", agent(), runtime("managed", disabledDir)),
    ).toMatchObject({ available: false, via: "none", reason: "unknown-agent" });
  });

  it("配置型 direct 看真实配置；缺失时 direct-config-missing", () => {
    process.env.WEMIND_CONTROL_BRAIN = "1";
    const dir = tmpDir();
    expect(controlToolsAvailability("brain", agent(), runtime("direct", dir))).toMatchObject({
      available: false,
      via: "none",
      reason: "direct-config-missing",
    });

    writeControlEntry(dir);
    expect(controlToolsAvailability("brain", agent(), runtime("direct", dir))).toMatchObject({
      available: true,
      via: "config-installed",
      reason: "direct-config-entry",
    });
  });

  it("配置型 worker 的 direct 会话由 ACP session 注入控制 MCP，不依赖配置文件条目", () => {
    process.env.WEMIND_CONTROL_WORKER = "1";
    const dir = tmpDir();
    expect(controlToolsAvailability("worker", agent(), runtime("direct", dir))).toMatchObject({
      available: true,
      via: "acp",
      reason: "acp-session",
    });
  });
});

describe("configDirectControlHint", () => {
  it("配置型 direct 可用时要求显式带 role 和固定 account", () => {
    process.env.WEMIND_CONTROL_BRAIN = "1";
    const dir = tmpDir();
    writeControlEntry(dir);
    const ag = agent();
    const hint = configDirectControlHint("brain", ag, runtime("direct", dir), "acct-a");
    expect(hint).toContain('role: "brain"');
    expect(hint).toContain('account: "acct-a"');
    expect(hint).toContain("wemind_account_list");
    expect(hint).toContain("明确报 role/account 是不被接受的参数");
    expect(hint).not.toContain("若某工具报参数错误，说明当前连接已自动固定身份");
  });

  it("managed、ACP 投递或配置缺失时不提示", () => {
    process.env.WEMIND_CONTROL_BRAIN = "1";
    const dir = tmpDir();
    writeControlEntry(dir);
    expect(configDirectControlHint("brain", agent(), runtime("managed", dir), "acct-a")).toBeNull();
    expect(
      configDirectControlHint(
        "brain",
        agent({ acpMcpServers: true }),
        runtime("direct", dir),
        "acct-a",
      ),
    ).toBeNull();
    expect(
      configDirectControlHint("brain", agent(), runtime("direct", tmpDir()), "acct-a"),
    ).toBeNull();
  });
});

describe("mediaReplyHint", () => {
  it("可用时出现 wemind_attach_file 与 from_task_id 说明", () => {
    const text = mediaReplyHint(
      { role: "worker", available: true, via: "acp", reason: "acp-session" },
      "claude",
    );
    expect(text).toContain("wemind_attach_file");
    expect(text).toContain("from_task_id");
    expect(text).toContain("相对路径");
    expect(text).toContain("不要用 Markdown");
  });

  it("不可用时不出现工具名，给出安装/切换指引和禁止链接", () => {
    const text = mediaReplyHint(
      { role: "brain", available: false, via: "none", reason: "direct-config-missing" },
      "claude",
    );
    expect(text).not.toContain("wemind_attach_file");
    expect(text).toContain("wemind control-mcp install --agent claude");
    expect(text).toContain("链接不会作为文件发出");
  });
});
