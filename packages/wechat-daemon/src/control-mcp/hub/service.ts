import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";

import type { LeveledLog } from "../../shared/io/leveled-log.js";
import type { ControlContext, ControlSource } from "../shared/protocol.js";
import {
  allowedHost,
  allowedOrigin,
  bearerToken,
  tokenMatches,
  writeJson,
  writeUnauthorized,
} from "../server/server.js";
import { createHubServer } from "./hub-tools.js";
import {
  HUB_HEALTH_PATH,
  HUB_MCP_PATH,
  HUB_PROTOCOL,
  hubPortFromEnv,
  readHubRuntime,
  removeHubRuntime,
  writeHubRuntime,
  type ControlHubRuntime,
} from "./state.js";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export type ControlHubOptions = {
  root?: string;
  port?: number;
  version: string;
  log: LeveledLog;
};

export type ControlHubHandle = {
  runtime: ControlHubRuntime;
  close: () => Promise<void>;
};

function headerValue(req: http.IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function contextFromHeaders(req: http.IncomingMessage): ControlContext {
  const sourceHeader = headerValue(req, "x-wemind-source");
  const source: ControlSource =
    sourceHeader === "worker" ? "worker" : sourceHeader === "brain" ? "brain" : "external";
  const rawTaskId = headerValue(req, "x-wemind-task-id");
  const taskId =
    rawTaskId && Number.isInteger(Number(rawTaskId)) && Number(rawTaskId) > 0
      ? Number(rawTaskId)
      : undefined;
  const cwd = headerValue(req, "x-wemind-cwd");
  return { source, ...(taskId ? { taskId } : {}), ...(cwd ? { cwd } : {}) };
}

/**
 * 启动全局控制 MCP hub HTTP 服务（始终 Bearer，固定端口；token 首次生成后持久化）。
 */
export async function startControlHubServer(opts: ControlHubOptions): Promise<ControlHubHandle> {
  const root = opts.root ?? WEMIND_ROOT;
  const existing = readHubRuntime(root);
  const token = existing?.token || randomBytes(32).toString("hex");
  const port = opts.port ?? hubPortFromEnv();
  const contextStorage = new AsyncLocalStorage<ControlContext>();

  const handler = createMcpHandler(
    () =>
      createHubServer({
        version: opts.version,
        root,
        context: contextStorage.getStore() ?? { source: "external" },
      }),
    { responseMode: "auto", maxRequestBodySize: MAX_BODY_BYTES },
  );
  const mcpNode = toNodeHandler(handler, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (e) => opts.log("warn", "control hub adapter error:", String(e)),
  });

  const httpServer = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${HOST}`);
    } catch {
      writeJson(res, 400, { error: "bad request" });
      return;
    }
    if (!allowedHost(req.headers.host)) {
      writeJson(res, 403, { error: "forbidden host" });
      return;
    }
    if (!allowedOrigin(req.headers.origin)) {
      writeJson(res, 403, { error: "forbidden origin" });
      return;
    }
    if (url.pathname === HUB_HEALTH_PATH && (req.method === "GET" || req.method === "HEAD")) {
      writeJson(res, 200, {
        ok: true,
        role: "hub",
        protocol: HUB_PROTOCOL,
        version: opts.version,
        pid: process.pid,
      });
      return;
    }
    if (url.pathname !== HUB_MCP_PATH) {
      writeJson(res, 404, { error: "not found" });
      return;
    }
    // hub 永远校验 Bearer：WEMIND_CONTROL_AUTH=0 只影响账号内 daemon 控制服务。
    if (!tokenMatches(bearerToken(req), token)) {
      writeUnauthorized(res);
      return;
    }
    contextStorage.run(contextFromHeaders(req), () => {
      void mcpNode(req, res);
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, HOST, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const actualPort = (httpServer.address() as AddressInfo).port;
  const runtime: ControlHubRuntime = {
    protocol: HUB_PROTOCOL,
    url: `http://${HOST}:${actualPort}${HUB_MCP_PATH}`,
    port: actualPort,
    token,
    pid: process.pid,
    version: opts.version,
    startedAt: Date.now(),
  };
  writeHubRuntime(runtime, root);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    removeHubRuntime(root, process.pid);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
  };
  return { runtime, close };
}
