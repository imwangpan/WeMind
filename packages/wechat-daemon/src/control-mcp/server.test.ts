import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLogger } from "@wemind/wechat-ilink-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindLogger } from "../shared/io/leveled-log.js";
import { initTasks, resetTasksForTest } from "../tasks/task-manager.js";
import { controlRuntimePath } from "./runtime.js";
import { startControlMcpServer, type ControlMcpHandle } from "./server.js";

const log = bindLogger(createLogger("control-mcp-test"));
const TOOLS = [
  "wemind_daemon_status",
  "wemind_task_list",
  "wemind_task_status",
  "wemind_task_dispatch",
  "wemind_task_inject",
  "wemind_task_stop",
];

let dir: string;
let handle: ControlMcpHandle | null;
const oldPort = process.env.WEMIND_CONTROL_PORT;
const oldEnabled = process.env.WEMIND_CONTROL_MCP;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-mcp-"));
  process.env.WEMIND_CONTROL_MCP = "1";
  process.env.WEMIND_CONTROL_PORT = "0";
  resetTasksForTest(dir);
  initTasks(dir);
  handle = null;
});

afterEach(async () => {
  await handle?.close();
  handle = null;
  resetTasksForTest();
  fs.rmSync(dir, { recursive: true, force: true });
  if (oldPort === undefined) delete process.env.WEMIND_CONTROL_PORT;
  else process.env.WEMIND_CONTROL_PORT = oldPort;
  if (oldEnabled === undefined) delete process.env.WEMIND_CONTROL_MCP;
  else process.env.WEMIND_CONTROL_MCP = oldEnabled;
});

async function start(): Promise<ControlMcpHandle> {
  const started = await startControlMcpServer({
    owner: "owner-1",
    dataDir: dir,
    version: "0.0.0-test",
    log,
  });
  expect(started).not.toBeNull();
  handle = started;
  return started!;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content?.[0];
  return first && first.type === "text" ? first.text : JSON.stringify(result);
}

async function connect(runtime: ControlMcpHandle): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(runtime.url), {
    requestInit: { headers: { authorization: `Bearer ${runtime.runtime.token}` } },
  });
  const client = new Client(
    { name: "control-mcp-test", version: "0.0.0-test" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return client;
}

describe("控制 MCP HTTP 端点", () => {
  it("写 runtime 文件（权限 0600），健康检查不需要 token", async () => {
    const started = await start();
    const file = controlRuntimePath(dir);
    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    const health = await fetch(started.url.replace(/\/mcp$/, "/health"));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, protocol: 1 });
  });

  it("没有 token / token 不对时拒绝 /mcp", async () => {
    const started = await start();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const noToken = await fetch(started.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });
    expect(noToken.status).toBe(401);
    expect(noToken.headers.get("www-authenticate")).toContain("Bearer");

    const badToken = await fetch(started.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer wrong",
      },
      body,
    });
    expect(badToken.status).toBe(401);
  });

  it("拒绝非本机 Origin", async () => {
    const started = await start();
    const res = await fetch(started.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${started.runtime.token}`,
        origin: "http://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(403);
  });

  it("列出 6 个工具，并能读取 daemon/任务状态", async () => {
    const started = await start();
    const client = await connect(started);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());

    const daemon = await client.callTool({ name: "wemind_daemon_status", arguments: {} });
    expect(daemon.isError).not.toBe(true);
    const status = JSON.parse(textOf(daemon)) as { owner: string; version: string };
    expect(status.owner).toBe("owner-1");
    expect(status.version).toBe("0.0.0-test");

    const list = await client.callTool({ name: "wemind_task_list", arguments: {} });
    expect(list.isError).not.toBe(true);
    expect(textOf(list)).toContain("（没有任务）");
    await client.close();
  });

  it("dispatch 拒绝相对路径，inject/status/stop 对不存在的任务给出可读错误", async () => {
    const started = await start();
    const client = await connect(started);

    const bad = await client.callTool({
      name: "wemind_task_dispatch",
      arguments: { instruction: "做点事", cwd: "relative/dir" },
    });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("绝对路径");

    const missing = await client.callTool({
      name: "wemind_task_status",
      arguments: { task_id: 999 },
    });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("没有 #999 号任务");

    const inject = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "继续" },
    });
    expect(inject.isError).toBe(true);
    expect(textOf(inject)).toContain("没有 #999 号任务");

    const stop = await client.callTool({
      name: "wemind_task_stop",
      arguments: { task_id: 999 },
    });
    expect(stop.isError).toBe(true);
    expect(textOf(stop)).toContain("没有 #999");
    await client.close();
  });

  it("关闭时删掉 runtime 文件", async () => {
    const started = await start();
    const file = controlRuntimePath(dir);
    expect(fs.existsSync(file)).toBe(true);
    await started.close();
    handle = null;
    expect(fs.existsSync(file)).toBe(false);
  });

  it("WEMIND_CONTROL_MCP=0 时不启动", async () => {
    process.env.WEMIND_CONTROL_MCP = "0";
    const started = await startControlMcpServer({
      owner: "owner-1",
      dataDir: dir,
      version: "0.0.0-test",
      log,
    });
    expect(started).toBeNull();
    expect(fs.existsSync(controlRuntimePath(dir))).toBe(false);
  });
});
