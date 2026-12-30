import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedAgent } from "../agents/brain-agents.js";
import {
  buildEntry,
  controlConfigStatusAt,
  hubEntryDefinition,
  installControlConfigAt,
  removeControlConfigAt,
} from "./config-install.js";
import { writeHubPort, writeHubToken } from "./hub/state.js";

function agent(file: string): ResolvedAgent {
  return {
    name: "pi",
    realHome: path.dirname(file),
    mcpConfigFile: path.basename(file),
    mcpFormat: "jsonMcpServers",
    mcpDelivery: "config",
  } as unknown as ResolvedAgent;
}

const entry = {
  name: "wemind_control",
  definition: {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: ["C:\\wemind\\dist\\cli.js", "control-mcp", "proxy"],
  },
};

let dirs: string[] = [];

function makeFile(content: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-install-"));
  dirs.push(dir);
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, JSON.stringify(content, null, 2));
  return file;
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

describe("config 型 Agent 的控制 MCP 安装", () => {
  it("写入时保留其它 MCP，并备份原文件", () => {
    const file = makeFile({
      mcpServers: { existing: { command: "node", args: ["server.js"] } },
      otherKey: true,
    });
    const ag = agent(file);

    const result = installControlConfigAt(ag, file, entry);

    expect(result.changed).toBe(true);
    expect(result.backup).toBeTruthy();
    expect(fs.existsSync(result.backup!)).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(written.otherKey).toBe(true);
    expect(written.mcpServers.existing).toEqual({ command: "node", args: ["server.js"] });
    expect(written.mcpServers.wemind_control).toEqual(entry.definition);

    const status = controlConfigStatusAt(ag, file, entry);
    expect(status.installed).toBe(true);
    expect(status.matches).toBe(true);
    expect(status.changed).toBe(false);
    expect(status.before).toEqual(entry.definition);
  });

  it("env 不同视为配置不一致，重新 install 会补 env", () => {
    const file = makeFile({ mcpServers: {} });
    const ag = agent(file);
    const old = { ...entry, definition: { ...entry.definition } };
    installControlConfigAt(ag, file, old);
    const withEnv = {
      ...entry,
      definition: { ...entry.definition, env: { WECHAT_DATA_DIR: "C:/custom" } },
    };
    const status = controlConfigStatusAt(ag, file, withEnv);
    expect(status.installed).toBe(true);
    expect(status.matches).toBe(false);
    const result = installControlConfigAt(ag, file, withEnv);
    expect(result.changed).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(written.mcpServers.wemind_control.env).toEqual({ WECHAT_DATA_DIR: "C:/custom" });
  });

  it("重复安装同一份配置不产生新备份", () => {
    const file = makeFile({ mcpServers: {} });
    const ag = agent(file);
    installControlConfigAt(ag, file, entry);
    const again = installControlConfigAt(ag, file, entry);
    expect(again.changed).toBe(false);
    expect(again.backup).toBeUndefined();
  });

  it("dry-run 只报告，不写文件、不备份", () => {
    const original = { mcpServers: { existing: { command: "node" } } };
    const file = makeFile(original);
    const result = installControlConfigAt(agent(file), file, entry, { dryRun: true });

    expect(result.changed).toBe(true);
    expect(result.dryRun).toBe(true);
    expect(result.backup).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual(original);
  });

  it("remove 只删除 wemind_control，其它条目保留", () => {
    const file = makeFile({
      mcpServers: { existing: { command: "node" }, wemind_control: entry.definition },
    });
    const ag = agent(file);
    const result = removeControlConfigAt(ag, file, entry);

    expect(result.changed).toBe(true);
    const written = JSON.parse(fs.readFileSync(file, "utf-8"));
    expect(written.mcpServers.existing).toEqual({ command: "node" });
    expect(written.mcpServers.wemind_control).toBeUndefined();
    expect(controlConfigStatusAt(ag, file, entry).changed).toBe(false);
  });

  it("配置语法坏了直接报错，不覆盖原文件", () => {
    const file = makeFile({});
    fs.writeFileSync(file, "{ broken json");
    const before = fs.readFileSync(file, "utf-8");

    expect(() => installControlConfigAt(agent(file), file, entry)).toThrow(/无法解析|不写入/);
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
  });

  it("hub 停止后仍能按持久 token 还原相同条目，不会误判过期", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-hub-entry-"));
    dirs.push(root);
    writeHubToken("tok-persist", root);
    const def = hubEntryDefinition(root);
    expect(def.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(def.headers?.Authorization).toBe("Bearer tok-persist");
  });

  it("hub 停止后按上次实际端口比对，自定义端口不误判过期", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-hub-port-"));
    dirs.push(root);
    const prev = process.env.WEMIND_CONTROL_HUB_PORT;
    delete process.env.WEMIND_CONTROL_HUB_PORT;
    try {
      writeHubToken("tok-port", root);
      writeHubPort(19_001, root);
      const def = hubEntryDefinition(root);
      expect(def.url).toBe("http://127.0.0.1:19001/mcp");
      const file = makeFile({ mcpServers: { wemind_control: def } });
      const status = controlConfigStatusAt(agent(file), file, {
        name: "wemind_control",
        definition: def,
      });
      expect(status.matches).toBe(true);
      expect(status.changed).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.WEMIND_CONTROL_HUB_PORT;
      else process.env.WEMIND_CONTROL_HUB_PORT = prev;
    }
  });

  it("hubEntryDefinition 按 Agent 类型生成 HTTP type（Cline / OpenCode）", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-type-"));
    dirs.push(dir);
    const root = path.join(dir, "root");
    writeHubToken("tok", root);
    writeHubPort(8777, root);
    expect(hubEntryDefinition(root, { mcpHttpType: "streamableHttp" }).type).toBe("streamableHttp");
    expect(hubEntryDefinition(root, { mcpHttpType: "remote" }).type).toBe("remote");
    expect(hubEntryDefinition(root)).toMatchObject({ type: "http" });
  });

  it("dry-run 只读持久 token 生成预览，不拉起 hub", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-hub-dry-"));
    dirs.push(root);
    const built = buildEntry({ dryRun: true, root, cliEntry: "C:/wemind/dist/cli.js" });
    expect(built.definition.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(fs.existsSync(path.join(root, "control-hub.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "hub-wrapper.pid"))).toBe(false);
  });
});
