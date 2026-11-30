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
 *
 * 懒连接：daemon 重启后 token 会变，下一次请求重新读 runtime 文件并重连；tools/list 可安全重试一次，
 * tools/call 失败只重置连接、由调用方重试，避免网络中断后自动重放导致重复派发任务。
 */
export async function startProxy(loadBackend: () => ControlBackend): Promise<Server> {
  const server = new Server(
    { name: "wemind_control_proxy", version: VERSION },
    { capabilities: { tools: {} } },
  );

  let client: Client | null = null;
  let connecting: Promise<Client> | null = null;

  const drop = async () => {
    const old = client;
    client = null;
    await old?.close().catch(() => undefined);
  };

  const current = async (): Promise<Client> => {
    if (client) return client;
    if (!connecting) {
      connecting = connectBackend(loadBackend())
        .then((next) => {
          client = next;
          return next;
        })
        .finally(() => {
          connecting = null;
        });
    }
    return connecting;
  };

  const forward = async <T>(fn: (c: Client) => Promise<T>, retry: boolean): Promise<T> => {
    try {
      return await fn(await current());
    } catch (err) {
      await drop();
      if (!retry) throw err;
      return fn(await current());
    }
  };

  server.setRequestHandler("tools/list", async (request) =>
    forward((c) => c.listTools(request.params), true),
  );
  server.setRequestHandler("tools/call", async (request) =>
    forward((c) => c.callTool(request.params), false),
  );
  await server.connect(new StdioServerTransport());
  return server;
}
