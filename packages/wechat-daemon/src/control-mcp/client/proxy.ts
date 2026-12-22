import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server, type Transport } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createLogger } from "@wemind/wechat-ilink-core";

import { CONTROL_MCP_GUIDE, WORKER_CONTROL_MCP_GUIDE } from "../shared/instructions.js";
import type { ControlSource } from "../shared/protocol.js";
import { CLI_VERSION } from "../../shared/version.js";
import { resolveProxyBackendLive, type ControlBackend } from "./proxy-backend.js";

const log = createLogger("control-mcp");

/**
 * 连接 daemon 的本地 HTTP MCP。只支持本机地址（proxy-backend.ts 已校验），令牌走 Bearer。
 */
export async function connectBackend(
  backend: ControlBackend,
  source: ControlSource = "external",
): Promise<Client> {
  if (backend.protocol !== 1) {
    throw new Error(`控制 MCP 协议不匹配：daemon 是 ${backend.protocol}，本 CLI 只支持 1。`);
  }
  const transport = new StreamableHTTPClientTransport(new URL(backend.url), {
    requestInit: {
      headers: {
        authorization: `Bearer ${backend.token}`,
        ...(source !== "external" ? { "x-wemind-source": source } : {}),
        ...(process.env.WEMIND_TASK_ID ? { "x-wemind-task-id": process.env.WEMIND_TASK_ID } : {}),
        ...(process.cwd() ? { "x-wemind-cwd": process.cwd() } : {}),
      },
    },
  });
  const client = new Client(
    { name: "wemind-control-mcp", version: CLI_VERSION },
    { capabilities: {} },
  );
  await client.connect(transport);
  return client;
}

export type ControlProxy = {
  server: Server;
  close: () => Promise<void>;
};

/**
 * 对 stdio 客户端暴露的代理：tools/list 与 tools/call 原样转发给 daemon。
 *
 * 不做本地工具缓存/改写：daemon 是唯一权威，工具集合随 daemon 版本变化而变化。
 *
 * 懒连接：daemon 重启后 token 会变，下一次请求重新读 runtime 文件并重连；tools/list 可安全重试一次，
 * tools/call 失败只重置连接、由调用方重试，避免网络中断后自动重放导致重复派发任务。
 */
function envControlRole(): ControlSource | undefined {
  const raw = process.env.WEMIND_CONTROL_ROLE;
  return raw === "brain" || raw === "worker" ? raw : undefined;
}

export async function startProxy(
  loadBackend: () => ControlBackend | Promise<ControlBackend>,
  transport: Transport = new StdioServerTransport(),
  source: ControlSource = "external",
): Promise<ControlProxy> {
  const resolvedSource = envControlRole() ?? source;
  const server = new Server(
    { name: "wemind_control_proxy", version: CLI_VERSION },
    {
      capabilities: { tools: {} },
      instructions: resolvedSource === "worker" ? WORKER_CONTROL_MCP_GUIDE : CONTROL_MCP_GUIDE,
    },
  );

  let client: Client | null = null;
  let connecting: Promise<Client> | null = null;
  let closed = false;

  const drop = async (): Promise<void> => {
    const old = client;
    client = null;
    await old?.close().catch(() => undefined);
  };

  const current = async (): Promise<Client> => {
    if (closed) throw new Error("控制 MCP proxy 已关闭");
    if (client) return client;
    if (!connecting) {
      connecting = Promise.resolve(loadBackend())
        .then((backend) => connectBackend(backend, resolvedSource))
        .then(async (next) => {
          if (closed) {
            await next.close().catch(() => undefined);
            throw new Error("控制 MCP proxy 已关闭");
          }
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
  // 不在这里连 daemon：MCP 客户端可能先启动、daemon 后启动；首次工具调用再连接并给出可操作错误。
  await server.connect(transport);

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await server.close().catch(() => undefined);
    await drop();
  };

  return { server, close };
}

/**
 * `wemind control-mcp proxy` 的入口：一直转到客户端关闭 stdin 或收到 SIGINT/SIGTERM。
 *
 * stdout 只走 MCP 协议帧；日志走 createLogger（stderr）。
 */
export async function runControlProxy(
  dataDir?: string,
  source: ControlSource = "external",
): Promise<void> {
  const proxy = await startProxy(
    () => resolveProxyBackendLive(process.env, dataDir),
    undefined,
    source,
  );
  log.info(`stdio 桥接就绪 v${CLI_VERSION}；首次工具调用时连接 daemon`);

  let closing = false;
  await new Promise<void>((resolve) => {
    const shutdown = (signal: string): void => {
      if (closing) return;
      closing = true;
      log.info(`收到 ${signal}，关闭桥接`);
      resolve();
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.stdin.once("end", () => shutdown("stdin end"));
    process.stdin.once("close", () => shutdown("stdin close"));
  });
  await proxy.close();
}
