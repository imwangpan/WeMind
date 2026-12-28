import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startControlHubServer } from "./service.js";
import { callHubTool } from "./router.js";
import type { ControlContext } from "../shared/protocol.js";

let root = "";
let servers: Array<{ close: () => Promise<void> }> = [];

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

async function startFakeDaemon(dataDir: string, owner: string, pid = process.pid) {
  const mcp = new McpServer({ name: "fake-daemon", version: "1.0.0" });
  mcp.registerTool(
    "wemind_whoami",
    { title: "whoami", description: "who", inputSchema: {} },
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ owner, got: "ok" }) }],
    }),
  );
  const handler = createMcpHandler(() => mcp, { responseMode: "auto" });
  const node = toNodeHandler(handler);
  const http = await import("node:http");
  const server = http.createServer((req, res) => void node(req, res));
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
});
