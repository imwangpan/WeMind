import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createLogger } from "@wemind/wechat-ilink-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { bindLogger } from "../../shared/io/leveled-log.js";
import { initTasks, resetTasksForTest } from "../../tasks/task-manager.js";
import { controlRuntimePath } from "./runtime.js";
import { startControlMcpServer, type ControlMcpHandle } from "./server.js";

const log = bindLogger(createLogger("control-mcp-test"));
const TOOLS = [
  "wemind_help",
  "wemind_daemon_status",
  "wemind_task_list",
  "wemind_task_status",
  "wemind_task_dispatch",
  "wemind_task_inject",
  "wemind_task_restore",
  "wemind_task_handoff",
  "wemind_task_stop",
  "wemind_whoami",
  "wemind_agent_guide",
  "wemind_agent_spec",
  "wemind_agent_list",
  "wemind_agent_check",
  "wemind_attach_file",
  "wemind_memory_search",
  "wemind_memory_list",
  "wemind_memory_show",
  "wemind_memory_save",
  "wemind_memory_forget",
  "wemind_memory_export",
];
const FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

let dir: string;
let handle: ControlMcpHandle | null;
const oldPort = process.env.WEMIND_CONTROL_PORT;
const oldEnabled = process.env.WEMIND_CONTROL_MCP;
const oldAuth = process.env.WEMIND_CONTROL_AUTH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-mcp-"));
  process.env.WEMIND_CONTROL_MCP = "1";
  process.env.WEMIND_CONTROL_PORT = "0";
  delete process.env.WEMIND_CONTROL_AUTH;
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
  if (oldAuth === undefined) delete process.env.WEMIND_CONTROL_AUTH;
  else process.env.WEMIND_CONTROL_AUTH = oldAuth;
});

function rawRequest(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "GET", headers },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function postJson(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

async function start(
  extra: Partial<Parameters<typeof startControlMcpServer>[0]> = {},
): Promise<ControlMcpHandle> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const started = await startControlMcpServer({
      owner: "owner-1",
      dataDir: dir,
      version: "0.0.0-test",
      log,
      ...extra,
    });
    expect(started).not.toBeNull();
    if (!started) break;
    if (!FETCH_BAD_PORTS.has(started.port)) {
      handle = started;
      return started;
    }
    // Node fetch 会拒绝 5060/5061 等协议端口；listen(0) 偶尔会分到这些端口。
    await started.close();
  }
  throw new Error("控制 MCP 测试没有拿到 fetch 可访问的端口");
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content?.[0];
  return first && first.type === "text" ? first.text : JSON.stringify(result);
}

async function connect(
  runtime: ControlMcpHandle,
  headers: Record<string, string> = {},
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(runtime.url), {
    requestInit: {
      headers: { authorization: `Bearer ${runtime.runtime.token}`, ...headers },
    },
  });
  const client = new Client(
    { name: "control-mcp-test", version: "0.0.0-test" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return client;
}

describe("控制 MCP HTTP 端点", () => {
  it("拒绝非本机 Host 和畸形 URL", async () => {
    const started = await start();
    const badHost = await rawRequest(started.port, "/health", { host: "evil.example" });
    expect(badHost.status).toBe(403);
    const badUrl = await rawRequest(started.port, "//[", { host: "127.0.0.1" });
    expect(badUrl.status).toBe(400);
  });

  it("stop 成功时 isError 为 false", async () => {
    const started = await start();
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "owner-1",
            agent: "worker",
            key: "task-1@owner-1",
            status: "interrupted",
            turns: 0,
            startedAt: 1,
          },
        ],
        nextId: { "owner-1": 2 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const client = await connect(started, { "x-wemind-source": "brain" });
    try {
      const result = await client.callTool({
        name: "wemind_task_stop",
        arguments: { task_id: 1 },
      });
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).toContain("🧹");
    } finally {
      await client.close();
    }
  });

  it("stop 后调用媒体收件人清理，并把丢弃的附件数写进回执", async () => {
    const seen: Array<number | "all" | undefined> = [];
    const started = await start({
      onTaskStopped: (id) => {
        seen.push(id);
        return 2;
      },
    });
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "owner-1",
            agent: "worker",
            key: "task-1@owner-1",
            status: "interrupted",
            turns: 0,
            startedAt: 1,
          },
        ],
        nextId: { "owner-1": 2 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const client = await connect(started, { "x-wemind-source": "brain" });
    try {
      const result = await client.callTool({
        name: "wemind_task_stop",
        arguments: { task_id: 1 },
      });
      expect(result.isError).not.toBe(true);
      expect(seen).toEqual([1]);
      expect(textOf(result)).toContain("2 个暂存的附件");
    } finally {
      await client.close();
    }
  });

  it("stop 省略编号时也清理唯一那条活任务的媒体", async () => {
    const seen: Array<number | "all" | undefined> = [];
    const started = await start({
      onTaskStopped: (id) => {
        seen.push(id);
        return 2;
      },
    });
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "owner-1",
            agent: "worker",
            key: "task-1@owner-1",
            status: "waiting",
            turns: 1,
            startedAt: 1,
          },
        ],
        nextId: { "owner-1": 2 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const client = await connect(started, { "x-wemind-source": "brain" });
    try {
      const result = await client.callTool({ name: "wemind_task_stop", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(seen).toEqual([1]);
      expect(textOf(result)).toContain("2 个暂存的附件");
    } finally {
      await client.close();
    }
  });

  it("写 runtime 文件（POSIX 0600），健康检查不需要 token", async () => {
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

  it("WEMIND_CONTROL_AUTH=0 时可以无 token 连接", async () => {
    process.env.WEMIND_CONTROL_AUTH = "0";
    const started = await start();
    const transport = new StreamableHTTPClientTransport(new URL(started.url), {
      requestInit: { headers: { "x-wemind-source": "brain" } },
    });
    const client = new Client(
      { name: "control-mcp-no-auth", version: "0.0.0-test" },
      { capabilities: {} },
    );
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    } finally {
      await client.close();
    }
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

  it("agent 工具只读：返回指南与规格，校验不存在的定义报错", async () => {
    const started = await start();
    const client = await connect(started, { "x-wemind-source": "brain" });
    try {
      const guide = await client.callTool({ name: "wemind_agent_guide", arguments: {} });
      expect(guide.isError).not.toBe(true);
      expect(textOf(guide)).toContain("agent verify");

      const spec = await client.callTool({
        name: "wemind_agent_spec",
        arguments: { format: "json" },
      });
      const specData = JSON.parse(textOf(spec)) as { fields: unknown[] };
      expect(specData.fields.length).toBeGreaterThan(0);

      const missing = await client.callTool({
        name: "wemind_agent_check",
        arguments: { target: "definitely-not-an-agent" },
      });
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toContain("definitely-not-an-agent");
    } finally {
      await client.close();
    }
  });

  it("列出 21 个工具，并能读取 daemon/任务状态", async () => {
    const started = await start();
    const client = await connect(started, { "x-wemind-source": "brain" });
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    const attach = tools.tools.find((t) => t.name === "wemind_attach_file");
    expect(attach?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(JSON.stringify(attach?.inputSchema)).toContain('"additionalProperties":false');
    const statusTool = tools.tools.find((t) => t.name === "wemind_task_status");
    expect(JSON.stringify(statusTool?.inputSchema)).not.toContain('"additionalProperties":false');
    expect(attach?.description).toContain("25 MB");
    expect(attach?.description).toContain("200 MB");
    const handoff = tools.tools.find((t) => t.name === "wemind_task_handoff");
    expect(handoff?.description).toContain("转为手机任务");
    expect(handoff?.description).toContain("转为 WeMind 任务");
    expect(handoff?.description).toContain("转为微信任务");
    expect(handoff?.description).toContain("cannot close your process");
    expect(client.getInstructions()).toContain("wemind_task_dispatch");

    const help = await client.callTool({ name: "wemind_help", arguments: {} });
    expect(help.isError).not.toBe(true);
    expect(textOf(help)).toContain("wemind_task_dispatch");

    const daemon = await client.callTool({ name: "wemind_daemon_status", arguments: {} });
    expect(daemon.isError).not.toBe(true);
    const status = JSON.parse(textOf(daemon)) as {
      owner: string;
      version: string;
      brain: { agent: string; usage: unknown; usage_label: string | null };
    };
    expect(status.owner).toBe("owner-1");
    expect(status.version).toBe("0.0.0-test");
    // 没有回合跑过时用量为空（不编个 0 出来），agent 名仍然可读
    expect(status.brain.usage).toBeNull();
    expect(status.brain.usage_label).toBeNull();
    expect(typeof status.brain.agent).toBe("string");

    const list = await client.callTool({ name: "wemind_task_list", arguments: {} });
    expect(list.isError).not.toBe(true);
    expect(textOf(list)).toContain("（没有任务）");

    const whoami = await client.callTool({ name: "wemind_whoami", arguments: {} });
    expect(whoami.isError).not.toBe(true);
    const whoamiData = (whoami as { structuredContent?: { data?: Record<string, unknown> } })
      .structuredContent?.data;
    expect(whoamiData).toMatchObject({
      from_task_id: null,
      can_dispatch: true,
      owner: "owner-1",
      source: "brain",
    });
    await client.close();
  });

  it("external 角色看不到 brain-only 工具，但能调用移交，whoami 标记不可派发", async () => {
    const started = await start();
    const client = await connect(started, { "x-wemind-source": "external" });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("wemind_task_list");
      expect(names).toContain("wemind_task_inject");
      expect(names).not.toContain("wemind_task_dispatch");
      expect(names).not.toContain("wemind_task_restore");
      expect(names).toContain("wemind_task_handoff");
      expect(names).not.toContain("wemind_task_stop");
      expect(client.getInstructions()).not.toContain("wemind_task_dispatch");
      expect(client.getInstructions()).toContain("wemind_task_handoff");
      const help = await client.callTool({ name: "wemind_help", arguments: {} });
      expect(textOf(help)).not.toContain("wemind_task_dispatch");
      const whoami = await client.callTool({ name: "wemind_whoami", arguments: {} });
      const data = (whoami as { structuredContent?: { data?: Record<string, unknown> } })
        .structuredContent?.data;
      expect(data).toMatchObject({
        from_task_id: null,
        can_dispatch: false,
        owner: "owner-1",
        source: "external",
      });
    } finally {
      await client.close();
    }
  });

  it("external 本地 Agent 可以移交会话，省略 session_id 时自动查找本地会话", async () => {
    const started = await start();
    const sessionRoot = path.join(dir, "pi-sessions");
    const projectDir = path.join(dir, "demo-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(path.join(sessionRoot, "demo-project"), { recursive: true });
    const sessionFile = path.join(
      sessionRoot,
      "demo-project",
      "2026-12-30T10-00-00_sid-auto.jsonl",
    );
    fs.writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", id: "sid-auto", timestamp: "2026-12-30T10:00:00Z", cwd: projectDir })}\n`,
    );
    const oldSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    const oldUserProfile = process.env.USERPROFILE;
    const oldHome = process.env.HOME;
    const fakeHome = path.join(dir, "home");
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    const client = await connect(started, { "x-wemind-source": "external" });
    try {
      const result = await client.callTool({
        name: "wemind_task_handoff",
        arguments: { agent: "pi", cwd: projectDir, summary: "转到手机继续" },
      });
      expect(result.isError).not.toBe(true);
      expect(textOf(result)).toContain("已交给 WeMind");
      expect(textOf(result)).toContain("#1");
      expect(textOf(result)).toContain("电脑端这个会话请停掉");
      const list = await client.callTool({ name: "wemind_task_list", arguments: {} });
      expect(textOf(list)).toContain("sid-auto");
      expect(textOf(list)).toContain("等你回复");
      const map = JSON.parse(
        fs.readFileSync(path.join(fakeHome, ".pi", "pi-acp", "session-map.json"), "utf-8"),
      ) as { sessions: Record<string, { sessionFile: string }> };
      expect(map.sessions["sid-auto"]?.sessionFile).toBe(sessionFile);
    } finally {
      await client.close();
      if (oldSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = oldSessionDir;
      if (oldUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = oldUserProfile;
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });

  it("worker 角色只保留只读与 inject，派发/结束工具不可见", async () => {
    const started = await start();
    const client = await connect(started, {
      "x-wemind-source": "worker",
      "x-wemind-task-id": "9",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("wemind_task_list");
      expect(names).toContain("wemind_task_status");
      expect(names).toContain("wemind_task_inject");
      expect(names).not.toContain("wemind_task_dispatch");
      expect(names).not.toContain("wemind_task_restore");
      expect(names).not.toContain("wemind_task_stop");
      const help = await client.callTool({ name: "wemind_help", arguments: {} });
      expect(textOf(help)).toContain("Worker role");
      const whoami = await client.callTool({ name: "wemind_whoami", arguments: {} });
      expect(whoami.isError).not.toBe(true);
      const whoamiData = (whoami as { structuredContent?: { data?: Record<string, unknown> } })
        .structuredContent?.data;
      expect(whoamiData).toMatchObject({
        from_task_id: 9,
        can_dispatch: false,
        owner: "owner-1",
        source: "worker",
      });
    } finally {
      await client.close();
    }
  });

  it("任务 API 拒绝 worker 派发，并返回稳定 JSON 信封", async () => {
    const started = await start();
    const res = await postJson(
      started.port,
      "/api/tasks",
      {
        authorization: `Bearer ${started.runtime.token}`,
        "x-wemind-source": "worker",
        "x-wemind-task-id": "9",
      },
      { action: "dispatch", instruction: "新任务" },
    );
    expect(res.status).toBe(400);
    const body = JSON.parse(res.body) as {
      schemaVersion: number;
      ok: boolean;
      error: { code: string };
    };
    expect(body.schemaVersion).toBe(1);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("task_forbidden");
  });

  it("dispatch 拒绝相对路径，inject/status/stop 对不存在的任务给出可读错误", async () => {
    const started = await start();
    const client = await connect(started, { "x-wemind-source": "brain" });

    const bad = await client.callTool({
      name: "wemind_task_dispatch",
      arguments: { instruction: "做点事", cwd: "relative/dir" },
    });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toContain("绝对路径");
    expect(
      (bad as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error?.code,
    ).toBe("invalid_argument");

    const longDispatch = await client.callTool({
      name: "wemind_task_dispatch",
      arguments: { instruction: "任".repeat(4_001) },
    });
    expect(longDispatch.isError).toBe(true);
    expect(textOf(longDispatch)).toContain("任务说明 4001 字，超过上限 4000");
    expect(
      (longDispatch as { structuredContent?: { error?: { code?: string } } }).structuredContent
        ?.error?.code,
    ).toBe("invalid_argument");

    const missing = await client.callTool({
      name: "wemind_task_status",
      arguments: { task_id: 999 },
    });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("没有 #999 号任务");
    expect(
      (missing as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error
        ?.code,
    ).toBe("task_not_found");

    const inject = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "继续" },
    });
    expect(inject.isError).toBe(true);
    expect(textOf(inject)).toContain("没有 #999 号任务");

    const longInject = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "字".repeat(16_001) },
    });
    expect(longInject.isError).toBe(true);
    expect(textOf(longInject)).toContain("消息正文 16001 字，超过上限 16000");

    const edgeInject = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "字".repeat(16_000) },
    });
    expect(edgeInject.isError).toBe(true);
    expect(textOf(edgeInject)).toContain("没有 #999 号任务");

    const spoofFrom = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "继续", from_task_id: 123 },
    });
    expect(spoofFrom.isError).toBe(true);
    expect(textOf(spoofFrom)).toContain("没有 #123 号发送任务");
    expect(
      (spoofFrom as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error
        ?.code,
    ).toBe("task_not_found");

    const noSender = await client.callTool({
      name: "wemind_task_inject",
      arguments: { task_id: 999, text: "继续", expects_reply: true },
    });
    expect(noSender.isError).toBe(true);
    expect(
      (noSender as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error
        ?.code,
    ).toBe("invalid_argument");

    const stop = await client.callTool({
      name: "wemind_task_stop",
      arguments: { task_id: 999 },
    });
    expect(stop.isError).toBe(true);
    expect(textOf(stop)).toContain("没有 #999");
    expect(
      (stop as { structuredContent?: { error?: { code?: string } } }).structuredContent?.error
        ?.code,
    ).toBe("task_not_found");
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

  it("WEMIND_CONTROL_MCP 的 false/off/no 与 0 等价", async () => {
    for (const value of ["0", "false", "off", "no"]) {
      process.env.WEMIND_CONTROL_MCP = value;
      const started = await startControlMcpServer({
        owner: "owner-1",
        dataDir: dir,
        version: "0.0.0-test",
        log,
      });
      expect(started).toBeNull();
      expect(fs.existsSync(controlRuntimePath(dir))).toBe(false);
    }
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

describe("brain 回合的派发", () => {
  it("delegation 开启时走 TaskDelegation 并返回 pending", async () => {
    const calls: unknown[] = [];
    const started = await startControlMcpServer({
      owner: "owner-1",
      dataDir: dir,
      version: "0.0.0-test",
      log,
      delegation: {
        dispatch: async (_owner: string, input: unknown) => {
          calls.push(input);
          return {
            ok: true,
            text: "⏳ 已安排后台任务 #7：10 秒内回复「拒绝」，我就自己接着做。",
            taskId: 7,
          };
        },
      } as never,
      isBrainTurn: () => true,
      delegationEnabled: () => true,
    });
    handle = started;
    const client = await connect(started!, { "x-wemind-source": "brain" });
    const result = await client.callTool({
      name: "wemind_task_dispatch",
      arguments: { instruction: "写一份报告", context: "用户想明天看" },
    });
    expect(result.isError).not.toBe(true);
    expect(textOf(result)).toContain("MUST_SEND_VERBATIM:");
    expect(textOf(result)).toContain("已安排后台任务 #7");
    expect(textOf(result)).toContain("10 秒");
    expect(textOf(result)).not.toContain('"status": "pending"');
    expect(calls).toEqual([
      {
        instruction: "写一份报告",
        context: "用户想明天看",
        agentKey: undefined,
        cwd: undefined,
      },
    ]);
    await client.close();
  });

  it("外部角色在 brain 回合中看不到派发工具，不会触发 delegation", async () => {
    const calls: unknown[] = [];
    const started = await startControlMcpServer({
      owner: "owner-1",
      dataDir: dir,
      version: "0.0.0-test",
      log,
      delegation: {
        dispatch: async (_owner: string, input: unknown) => {
          calls.push(input);
          return { ok: true, text: "不应调用", taskId: 9 };
        },
      } as never,
      isBrainTurn: (source) => source === "brain",
      delegationEnabled: () => true,
    });
    handle = started;
    const client = await connect(started!, { "x-wemind-source": "external" });
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).not.toContain("wemind_task_dispatch");
    expect(names).not.toContain("wemind_task_restore");
    expect(names).toContain("wemind_task_handoff");
    expect(names).not.toContain("wemind_task_stop");
    expect(calls).toEqual([]);
    await client.close();
  });

  it("delegation: off 时 brain 不能派发", async () => {
    const started = await startControlMcpServer({
      owner: "owner-1",
      dataDir: dir,
      version: "0.0.0-test",
      log,
      delegation: { dispatch: async () => ({ ok: true, text: "", taskId: 1 }) } as never,
      isBrainTurn: () => true,
      delegationEnabled: () => false,
    });
    handle = started;
    const client = await connect(started!, { "x-wemind-source": "brain" });
    const result = await client.callTool({
      name: "wemind_task_dispatch",
      arguments: { instruction: "写一份报告" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("delegation: off");
    await client.close();
  });

  it("wemind_task_list 输出待电脑继续状态和 session_id", async () => {
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 3,
            userId: "owner-1",
            agent: "codex",
            key: "task-3@owner-1",
            status: "on_computer",
            turns: 1,
            startedAt: 1,
            sessionId: "sess-tool-3",
          },
        ],
        nextId: { "owner-1": 4 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const started = await start();
    const client = await connect(started, { "x-wemind-source": "brain" });
    const list = await client.callTool({ name: "wemind_task_list", arguments: {} });
    expect(list.isError).not.toBe(true);
    expect(textOf(list)).toContain("待电脑继续");
    expect(textOf(list)).toContain("sess-tool-3");
    await client.close();
  });
});
