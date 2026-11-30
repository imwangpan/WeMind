import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import type { ControlBackend } from "./runtime.js";
import { VERSION } from "./version.js";

/**
 * 连接 daemon 的本地 HTTP MCP。只支持本机地址（runtime.ts 已校验），令牌走 Bearer。
 */
export async function connectBackend(backend: ControlBackend): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(backend.url), {
    requestInit: {
      headers: { authorization: `Bearer ${backend.token}` },
    },
  });
  const client = new Client({ name: "wemind-control-mcp", version: VERSION }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

/**
 * 对 stdio 客户端暴露的代理：tools/list 与 tools/call 原样转发给 daemon。
 *
 * 不做本地工具缓存/改写：daemon 是唯一权威，工具集合随 daemon 版本变化而变化。
 */
export async function startProxy(client: Client): Promise<Server> {
  const server = new Server(
    { name: "wemind_control_proxy", version: VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async () => client.listTools());
  server.setRequestHandler("tools/call", async (request) => client.callTool(request.params));
  await server.connect(new StdioServerTransport());
  return server;
}
