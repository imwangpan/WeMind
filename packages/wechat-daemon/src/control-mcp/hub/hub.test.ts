import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startControlHubServer } from "./service.js";
import { ensureHubToken, explicitHubPortFromEnv, readHubToken } from "./state.js";
import { callHubTool } from "./router.js";
import { createHubServer } from "./hub-tools.js";
import { ensureControlHubAsync } from "./manager.js";
import { killProcessTrees } from "../../shared/process/kill-tree.js";
import type { ControlContext } from "../shared/protocol.js";

let root = "";
let servers: Array<{ close: () => Promise<void> }> = [];
let dummies: ChildProcess[] = [];

/** 启动一个命令行含 wemind + cli.js 的假 daemon 进程，供 runtimePidAlive 的身份校验识别。 */
function fakeDaemonPid(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "wemind", "cli.js"], {
    stdio: "ignore",
  });
  dummies.push(child);
  return child.pid ?? process.pid;
}

function writeRegistry(
  r: string,
  accounts: Record<string, { label: string; addedAt: number }>,
  def?: string,
) {
  fs.mkdirSync(r, { recursive: true });
  fs.writeFileSync(
    path.join(r, "accounts.json"),
    JSON.stringify({
      ...(def ? { default: def } : {}),
      accounts: Object.fromEntries(
        Object.entries(accounts).map(([key, a]) => [
          key,
          { key, botId: key, userId: "u", baseUrl: "b", ...a },
        ]),
      ),
    }),
  );
}

async function startFakeDaemon(
  dataDir: string,
  owner: string,
  pid = fakeDaemonPid(),
  captured?: Array<Record<string, unknown>>,
) {
  const mcp = new McpServer({ name: "fake-daemon", version: "1.0.0" });
  mcp.registerTool(
    "wemind_whoami",
    { title: "whoami", description: "who", inputSchema: {} },
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ owner, got: "ok" }) }],
    }),
  );
  mcp.registerTool(
    "wemind_task_handoff",
    { title: "handoff", description: "handoff", inputSchema: {} },
    async (args) => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            owner,
            tool: "handoff",
            sessionId: (args as { session_id?: string }).session_id ?? null,
          }),
        },
      ],
    }),
  );
  const handler = createMcpHandler(() => mcp, { responseMode: "auto" });
  const node = toNodeHandler(handler);
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    captured?.push({ ...req.headers });
    void node(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "control-mcp.json"),
    JSON.stringify({
      protocol: 1,
      pid,
      url: `http://127.0.0.1:${port}/mcp`,
      token: "tok",
      auth: true,
      version: "1.0.0",
      startedAt: 1,
    }),
  );
  servers.push({
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  });
}

async function startPinnedHub(context: ControlContext): Promise<string> {
  const mcp = createHubServer({ version: "1.0.0", root, context });
  const handler = createMcpHandler(() => mcp, { responseMode: "auto" });
  const node = toNodeHandler(handler);
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    void node(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  servers.push({
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  });
  return `http://127.0.0.1:${port}/mcp`;
}

const ctx: ControlContext = { source: "external" };

function firstText(result: { content?: unknown }): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((c) => c.type === "text")?.text ?? "";
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-hub-"));
  servers = [];
});

afterEach(async () => {
  for (const s of servers) await s.close().catch(() => undefined);
  for (const d of dummies) d.kill();
  dummies = [];
  fs.rmSync(root, { recursive: true, force: true });
});

describe("hub 账号解析与路由", () => {
  it("显式 key/label 与默认账号路由到对应 daemon", async () => {
    writeRegistry(
      root,
      {
        aaaa1111aaaa1111: { label: "小明", addedAt: 1 },
        bbbb2222bbbb2222: { label: "小红", addedAt: 2 },
      },
      "aaaa1111aaaa1111",
    );
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A");
    await startFakeDaemon(path.join(root, "bbbb2222bbbb2222"), "B");

    const viaDefault = await callHubTool(undefined, "wemind_whoami", {}, { root, context: ctx });
    expect(firstText(viaDefault)).toContain('"owner":"A"');
    const viaLabel = await callHubTool("小红", "wemind_whoami", {}, { root, context: ctx });
    expect(firstText(viaLabel)).toContain('"owner":"B"');
    const viaKey = await callHubTool(
      "aaaa1111aaaa1111",
      "wemind_whoami",
      {},
      { root, context: ctx },
    );
    expect(firstText(viaKey)).toContain('"owner":"A"');
  });

  it("找不到账号、默认账号未运行都给出明确错误", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    await expect(callHubTool("nope", "wemind_whoami", {}, { root, context: ctx })).rejects.toThrow(
      /找不到账号「nope」.*aaaa1111aaaa1111/,
    );
    await expect(
      callHubTool(undefined, "wemind_whoami", {}, { root, context: ctx }),
    ).rejects.toThrow(/daemon 没在运行.*wemind start aaaa1111aaaa1111/);
  });

  it("label 重名要求传 key", async () => {
    writeRegistry(root, {
      aaaa1111aaaa1111: { label: "同名", addedAt: 1 },
      bbbb2222bbbb2222: { label: "同名", addedAt: 2 },
    });
    await expect(callHubTool("同名", "wemind_whoami", {}, { root, context: ctx })).rejects.toThrow(
      /对应多个账号/,
    );
  });

  it("没有账号时提示先 login", async () => {
    await expect(
      callHubTool(undefined, "wemind_whoami", {}, { root, context: ctx }),
    ).rejects.toThrow(/先运行 wemind login/);
  });

  it("空字符串账号选择不会被当成默认账号", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    await expect(callHubTool("", "wemind_whoami", {}, { root, context: ctx })).rejects.toThrow(
      /账号选择不能为空/,
    );
  });

  it("dataDir 只对内部角色生效：外部忽略，brain/worker 直连自定义目录", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A");
    const customDir = path.join(root, "custom-data");
    await startFakeDaemon(customDir, "C", undefined);

    const external = await callHubTool(
      undefined,
      "wemind_whoami",
      {},
      {
        root,
        context: { source: "external", dataDir: customDir },
      },
    );
    expect(firstText(external)).toContain('"owner":"A"');

    const brain = await callHubTool(
      "custom-data",
      "wemind_whoami",
      {},
      {
        root,
        context: { source: "brain", account: "custom-data", dataDir: customDir },
      },
    );
    expect(firstText(brain)).toContain('"owner":"C"');
  });
});

describe("hub HTTP 服务", () => {
  it("强制 Bearer、health 可用、account 参数转发且 account 不传给下游", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A");
    const hub = await startControlHubServer({
      root,
      port: 0,
      version: "1.0.0",
      log: () => undefined,
    });
    servers.push(hub);

    const health = await fetch(`http://127.0.0.1:${hub.runtime.port}/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as { role?: string };
    expect(healthBody.role).toBe("hub");

    const noAuth = await fetch(hub.runtime.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(noAuth.status).toBe(401);

    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hub.runtime.url), {
        requestInit: { headers: { authorization: `Bearer ${hub.runtime.token}` } },
      }),
    );
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("wemind_account_list");
    expect(
      listed.tools.find((t) => t.name === "wemind_whoami")?.inputSchema.properties,
    ).toHaveProperty("account");
    const result = await client.callTool({
      name: "wemind_whoami",
      arguments: { account: "小明" },
    });
    expect(firstText(result)).toContain('"owner":"A"');
    const accounts = await client.callTool({ name: "wemind_account_list", arguments: {} });
    expect(JSON.stringify(accounts.structuredContent)).toContain("aaaa1111aaaa1111");
    await client.close();
  });

  it("固定账号的 brain/worker 不暴露 account 与账号列表，按注入身份路由", async () => {
    writeRegistry(
      root,
      {
        aaaa1111aaaa1111: { label: "小明", addedAt: 1 },
        bbbb2222bbbb2222: { label: "小红", addedAt: 2 },
      },
      "aaaa1111aaaa1111",
    );
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A");
    await startFakeDaemon(path.join(root, "bbbb2222bbbb2222"), "B");

    const brainUrl = await startPinnedHub({
      source: "brain",
      account: "bbbb2222bbbb2222",
    });
    const brain = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    await brain.connect(new StreamableHTTPClientTransport(new URL(brainUrl)));
    const brainTools = await brain.listTools();
    const brainNames = brainTools.tools.map((t) => t.name);
    expect(brainNames).not.toContain("wemind_account_list");
    expect(brainNames).toContain("wemind_task_dispatch");
    expect(
      brainTools.tools.find((t) => t.name === "wemind_whoami")?.inputSchema.properties,
    ).not.toHaveProperty("account");
    expect(firstText(await brain.callTool({ name: "wemind_whoami", arguments: {} }))).toContain(
      '"owner":"B"',
    );
    await brain.close();

    const workerUrl = await startPinnedHub({
      source: "worker",
      account: "bbbb2222bbbb2222",
      taskId: 9,
    });
    const worker = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    await worker.connect(new StreamableHTTPClientTransport(new URL(workerUrl)));
    const workerTools = await worker.listTools();
    const workerNames = workerTools.tools.map((t) => t.name);
    expect(workerNames).not.toContain("wemind_account_list");
    expect(workerNames).not.toContain("wemind_task_dispatch");
    expect(workerNames).not.toContain("wemind_task_restore");
    expect(workerNames).not.toContain("wemind_task_handoff");
    expect(workerNames).not.toContain("wemind_task_stop");
    expect(workerNames).toContain("wemind_task_inject");
    expect(workerNames).toContain("wemind_attach_file");
    expect(
      workerTools.tools.find((t) => t.name === "wemind_whoami")?.inputSchema.properties,
    ).not.toHaveProperty("account");
    expect(workerTools.tools.find((t) => t.name === "wemind_task_list")?.description).toContain(
      "before sending a message to another task",
    );
    expect(firstText(await worker.callTool({ name: "wemind_whoami", arguments: {} }))).toContain(
      '"owner":"B"',
    );
    await worker.close();
  });

  it("配置型 direct 用 role+account 固定身份并按角色过滤工具", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A");
    const hub = await startControlHubServer({
      root,
      port: 0,
      version: "1.0.0",
      log: () => undefined,
    });
    servers.push(hub);
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hub.runtime.url), {
        requestInit: { headers: { authorization: `Bearer ${hub.runtime.token}` } },
      }),
    );
    const listed = await client.listTools();
    const whoamiProps = listed.tools.find((t) => t.name === "wemind_whoami")?.inputSchema
      .properties;
    expect(whoamiProps).toHaveProperty("account");
    expect(whoamiProps).toHaveProperty("role");
    expect(
      firstText(
        await client.callTool({
          name: "wemind_whoami",
          arguments: { role: "worker", account: "aaaa1111aaaa1111" },
        }),
      ),
    ).toContain('"owner":"A"');
    expect(
      firstText(
        await client.callTool({
          name: "wemind_task_stop",
          arguments: { role: "worker", account: "aaaa1111aaaa1111", task_id: 1 },
        }),
      ),
    ).toContain("仅 brain 角色可用");
    // 外部客户端不传 role/account 时：派发/停止/恢复不可用，但本地 Agent 可以移交会话。
    expect(
      firstText(
        await client.callTool({
          name: "wemind_task_stop",
          arguments: { task_id: 1 },
        }),
      ),
    ).toContain("仅 brain 角色可用");
    expect(
      firstText(
        await client.callTool({
          name: "wemind_task_dispatch",
          arguments: { instruction: "do it" },
        }),
      ),
    ).toContain("仅 brain 角色可用");
    expect(
      firstText(
        await client.callTool({
          name: "wemind_task_handoff",
          arguments: { session_id: "sid-1" },
        }),
      ),
    ).toContain('"tool":"handoff"');
    expect(
      firstText(
        await client.callTool({
          name: "wemind_task_handoff",
          arguments: { role: "worker", account: "aaaa1111aaaa1111", session_id: "sid-1" },
        }),
      ),
    ).toContain("worker 不能移交会话");
    expect(
      firstText(
        await client.callTool({
          name: "wemind_whoami",
          arguments: { role: "external" },
        }),
      ),
    ).toContain('"owner":"A"');
    expect(
      firstText(
        await client.callTool({
          name: "wemind_whoami",
          arguments: { role: "brain" },
        }),
      ),
    ).toContain("必须同时传 account");
    expect(
      firstText(
        await client.callTool({
          name: "wemind_whoami",
          arguments: { role: "worker" },
        }),
      ),
    ).toContain("必须同时传 account");
    await client.close();
  });

  it("hub 关闭重启后 token 保持不变，已安装配置不会失效", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    const first = await startControlHubServer({
      root,
      port: 0,
      version: "1.0.0",
      log: () => undefined,
    });
    const token = first.runtime.token;
    await first.close();
    expect(fs.existsSync(path.join(root, "control-hub.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "control-hub.token"))).toBe(true);

    const second = await startControlHubServer({
      root,
      port: 0,
      version: "1.0.0",
      log: () => undefined,
    });
    servers.push(second);
    expect(second.runtime.token).toBe(token);
  });

  it("忽略外部客户端伪造的身份头，但透传工作目录 x-wemind-cwd", async () => {
    writeRegistry(root, { aaaa1111aaaa1111: { label: "小明", addedAt: 1 } }, "aaaa1111aaaa1111");
    const captured: Array<Record<string, unknown>> = [];
    await startFakeDaemon(path.join(root, "aaaa1111aaaa1111"), "A", undefined, captured);
    const hub = await startControlHubServer({
      root,
      port: 0,
      version: "1.0.0",
      log: () => undefined,
    });
    servers.push(hub);

    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(hub.runtime.url), {
        requestInit: {
          headers: {
            authorization: `Bearer ${hub.runtime.token}`,
            "x-wemind-source": "brain",
            "x-wemind-task-id": "42",
            "x-wemind-cwd": "C:/forged",
          },
        },
      }),
    );
    const result = await client.callTool({ name: "wemind_whoami", arguments: {} });
    expect(firstText(result)).toContain('"owner":"A"');
    await client.close();

    const forwarded = captured.at(-1) ?? {};
    expect(forwarded["x-wemind-source"]).toBeUndefined();
    expect(forwarded["x-wemind-task-id"]).toBeUndefined();
    expect(forwarded["x-wemind-cwd"]).toBe("C:/forged");
  });

  it("并发首次启动不会覆盖另一个进程已发布的 token", () => {
    const dir = path.join(root, "token-race");
    fs.mkdirSync(dir, { recursive: true });
    const spy = vi.spyOn(fs, "linkSync").mockImplementationOnce((_tmp, target) => {
      fs.writeFileSync(target, "winner-token\n");
      throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
    });
    try {
      expect(ensureHubToken(dir)).toBe("winner-token");
      expect(readHubToken(dir)).toBe("winner-token");
    } finally {
      spy.mockRestore();
    }
  });

  it("文件系统不支持硬链接时回退到独占创建 token", () => {
    const dir = path.join(root, "token-no-link");
    fs.mkdirSync(dir, { recursive: true });
    const spy = vi.spyOn(fs, "linkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      const token = ensureHubToken(dir);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(readHubToken(dir)).toBe(token);
    } finally {
      spy.mockRestore();
    }
  });

  it("环境变量端口默认读取 process.env，也支持传入自定义环境", () => {
    const old = process.env.WEMIND_CONTROL_HUB_PORT;
    try {
      process.env.WEMIND_CONTROL_HUB_PORT = "19009";
      expect(explicitHubPortFromEnv()).toBe(19009);
      expect(explicitHubPortFromEnv({ WEMIND_CONTROL_HUB_PORT: "19010" })).toBe(19010);
    } finally {
      if (old === undefined) delete process.env.WEMIND_CONTROL_HUB_PORT;
      else process.env.WEMIND_CONTROL_HUB_PORT = old;
    }
  });
});

describe("ensureControlHub 并发", () => {
  it("两个调用同时启动时，竞争失败方等待已有 hub 就绪并返回成功", async () => {
    const fakeCli = path.join(root, "fake-cli.cjs");
    fs.writeFileSync(
      fakeCli,
      `const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
if (process.argv[2] !== "_hub-watchdog") process.exit(1);
const root = process.env.WEMIND_HOME;
const pidFile = path.join(root, "hub-wrapper.pid");
let existing = 0;
try { existing = parseInt(fs.readFileSync(pidFile, "utf8"), 10) || 0; } catch {}
if (existing && existing !== process.pid) process.exit(75);
fs.writeFileSync(pidFile, String(process.pid));
setTimeout(() => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "control-mcp", "hub", "run"], { stdio: "ignore", windowsHide: true });
  child.unref();
  fs.writeFileSync(path.join(root, "control-hub.json"), JSON.stringify({ protocol: 1, url: "http://127.0.0.1:1/mcp", port: 1, token: "tok", pid: child.pid, version: "1.0.0", startedAt: 1 }));
}, 500);
setInterval(() => {}, 1000);`,
    );
    try {
      const [a, b] = await Promise.all([
        ensureControlHubAsync({ cliPath: fakeCli, root, timeoutMs: 15_000 }),
        ensureControlHubAsync({ cliPath: fakeCli, root, timeoutMs: 15_000 }),
      ]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
    } finally {
      const pids: number[] = [];
      try {
        pids.push(Number.parseInt(fs.readFileSync(path.join(root, "hub-wrapper.pid"), "utf8"), 10));
      } catch {
        /* ignore */
      }
      try {
        const runtime = JSON.parse(fs.readFileSync(path.join(root, "control-hub.json"), "utf8"));
        pids.push(runtime.pid);
      } catch {
        /* ignore */
      }
      if (pids.length) killProcessTrees(pids);
    }
  });
});
