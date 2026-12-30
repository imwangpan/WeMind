import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";

import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";

import type { LeveledLog } from "../../shared/io/leveled-log.js";
import {
  CONTROL_MCP_GUIDE,
  EXTERNAL_CONTROL_MCP_GUIDE,
  WORKER_CONTROL_MCP_GUIDE,
} from "../shared/instructions.js";
import { registerControlTools } from "./tools.js";
import { handleTaskApi } from "./task-api.js";
import { TASK_API_PATH } from "../shared/task-api.js";
import {
  controlMcpAuthEnabled,
  controlMcpEnabled,
  controlMcpPort,
  removeControlRuntime,
  writeControlRuntime,
} from "./runtime.js";
import type { ControlContext, ControlRuntime, ControlSource } from "../shared/protocol.js";
import type { TaskDelegation } from "../../daemon/task-delegation.js";
import type { AttachFileContext } from "../../daemon/turn/attach-file.js";
import type { AttachFileResult } from "../shared/protocol.js";

export type ControlMcpOptions = {
  owner: string;
  dataDir: string;
  version: string;
  log: LeveledLog;
  /** 当前 daemon 的 brain 主动派活器；不传则 dispatch 直接启动。 */
  delegation?: TaskDelegation;
  isBrainTurn?: (source: ControlSource) => boolean;
  delegationEnabled?: () => boolean;
  onTaskStopped?: (id: number | "all" | undefined) => number;
  /** 暂存本轮要随最终回复发出的附件（wemind_attach_file）。 */
  attachFile?: (ctx: AttachFileContext, input: unknown) => Promise<AttachFileResult>;
  /** 记忆写入开关（账号 memory.enabled）；可传 getter 以实时读取设置。只读查询/导出不受影响。 */
  memoryEnabled?: boolean | (() => boolean);
  /** 当前工作目录（供记忆工具解析项目作用域）；proxy 可透传 x-wemind-cwd。 */
  memoryCwd?: string | (() => string | undefined);
};

export type ControlMcpHandle = {
  url: string;
  port: number;
  runtime: ControlRuntime;
  close: () => Promise<void>;
};

const HOST = "127.0.0.1";
const MCP_PATH = "/mcp";
const HEALTH_PATH = "/health";
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function createControlServer(opts: ControlMcpOptions, ctx: ControlContext): McpServer {
  const server = new McpServer(
    { name: "wemind_control", version: opts.version },
    {
      instructions:
        ctx.source === "worker"
          ? WORKER_CONTROL_MCP_GUIDE
          : ctx.source === "external"
            ? EXTERNAL_CONTROL_MCP_GUIDE
            : CONTROL_MCP_GUIDE,
    },
  );
  const memoryCwd =
    ctx.cwd ?? (typeof opts.memoryCwd === "function" ? opts.memoryCwd() : opts.memoryCwd);
  registerControlTools(server, {
    owner: opts.owner,
    dataDir: opts.dataDir,
    version: opts.version,
    log: opts.log,
    source: ctx.source,
    fromTaskId: ctx.taskId,
    delegation: opts.delegation,
    isBrainTurn: opts.isBrainTurn ? () => opts.isBrainTurn?.(ctx.source) ?? false : undefined,
    delegationEnabled: opts.delegationEnabled,
    onTaskStopped: opts.onTaskStopped,
    memoryEnabled: opts.memoryEnabled,
    memoryCwd,
    attachFile: opts.attachFile
      ? (ctx2, input) =>
          opts.attachFile!(
            { source: ctx.source, owner: opts.owner, headerTaskId: ctx.taskId },
            input,
          )
      : undefined,
  });
  return server;
}

export function bearerToken(req: http.IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (!raw) return null;
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  return match?.[1]?.trim() || null;
}

export function tokenMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1).toLowerCase();
  return host.split(":")[0]?.toLowerCase() || null;
}

export function allowedHost(host: string | undefined): boolean {
  const hostname = hostnameOf(host);
  if (!hostname) return true; // HTTP/1.0 客户端可能没有 Host；默认仍受 token 保护。
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

export function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (origin === "null") return true; // file:// 页面等本地客户端
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

export function writeUnauthorized(res: http.ServerResponse): void {
  res.writeHead(401, {
    "content-type": "application/json; charset=utf-8",
    "www-authenticate": 'Bearer realm="wemind-control"',
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "unauthorized" }));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(buf);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

/**
 * 启动 daemon 内的本地控制 MCP 端点。
 *
 * 只绑 127.0.0.1；地址与一次性令牌写进账号目录的 `control-mcp.json`，stdio bridge 据此连接。
 * 返回 null 表示被 `WEMIND_CONTROL_MCP=0` 显式关闭。
 */
export async function startControlMcpServer(
  opts: ControlMcpOptions,
): Promise<ControlMcpHandle | null> {
  if (!controlMcpEnabled()) {
    opts.log("info", "control MCP disabled by WEMIND_CONTROL_MCP=0");
    return null;
  }
  const token = randomBytes(32).toString("hex");
  const auth = controlMcpAuthEnabled();
  const contextStorage = new AsyncLocalStorage<ControlContext>();
  const handler = createMcpHandler(
    () => createControlServer(opts, contextStorage.getStore() ?? { source: "external" }),
    {
      responseMode: "auto",
      maxRequestBodySize: MAX_BODY_BYTES,
    },
  );
  const mcpNode = toNodeHandler(handler, {
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (e) => opts.log("warn", "control MCP adapter error:", String(e)),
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
    if (url.pathname === HEALTH_PATH && (req.method === "GET" || req.method === "HEAD")) {
      writeJson(res, 200, { ok: true, protocol: 1, version: opts.version, pid: process.pid });
      return;
    }
    if (url.pathname === TASK_API_PATH) {
      if (req.method !== "POST") {
        writeJson(res, 405, { error: "method not allowed" });
        return;
      }
      if (auth && !tokenMatches(bearerToken(req), token)) {
        writeUnauthorized(res);
        return;
      }
      const source: ControlSource =
        req.headers["x-wemind-source"] === "worker"
          ? "worker"
          : req.headers["x-wemind-source"] === "brain"
            ? "brain"
            : "external";
      const rawTaskId = req.headers["x-wemind-task-id"];
      const taskId =
        typeof rawTaskId === "string" &&
        Number.isInteger(Number(rawTaskId)) &&
        Number(rawTaskId) > 0
          ? Number(rawTaskId)
          : undefined;
      void readJsonBody(req)
        .then((body) =>
          handleTaskApi(
            {
              owner: opts.owner,
              source,
              ...(taskId ? { fromTaskId: taskId } : {}),
              log: opts.log,
              onTaskStopped: opts.onTaskStopped,
            },
            body,
          ),
        )
        .then((result) => writeJson(res, result.ok ? 200 : 400, result))
        .catch((e) => {
          opts.log("warn", "control task API failed:", String(e));
          if (!res.headersSent && !res.destroyed) {
            writeJson(res, 400, {
              schemaVersion: 1,
              ok: false,
              error: {
                code: "invalid_argument",
                message: "任务 API 请求体不是合法 JSON，或超过了大小上限。",
                retryable: false,
              },
              meta: { daemonPid: process.pid, generatedAt: Date.now(), source: "daemon" },
            });
          }
        });
      return;
    }
    if (url.pathname !== MCP_PATH) {
      writeJson(res, 404, { error: "not found" });
      return;
    }
    if (auth && !tokenMatches(bearerToken(req), token)) {
      writeUnauthorized(res);
      return;
    }
    const source: ControlSource =
      req.headers["x-wemind-source"] === "worker"
        ? "worker"
        : req.headers["x-wemind-source"] === "brain"
          ? "brain"
          : "external";
    const rawTaskId = req.headers["x-wemind-task-id"];
    const taskId =
      typeof rawTaskId === "string" && Number.isInteger(Number(rawTaskId)) && Number(rawTaskId) > 0
        ? Number(rawTaskId)
        : undefined;
    const cwdRaw = req.headers["x-wemind-cwd"];
    const cwd = typeof cwdRaw === "string" && cwdRaw.trim() ? cwdRaw.trim() : undefined;
    contextStorage.run({ source, ...(taskId ? { taskId } : {}), ...(cwd ? { cwd } : {}) }, () => {
      void mcpNode(req, res).catch((e) => {
        opts.log("warn", "control MCP request failed:", String(e));
        if (!res.headersSent && !res.destroyed) writeJson(res, 500, { error: "internal error" });
        else res.end();
      });
    });
  });

  httpServer.on("clientError", (_err, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (e: Error): void => {
      httpServer.off("listening", onListening);
      reject(e);
    };
    const onListening = (): void => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(controlMcpPort(), HOST);
  });

  const closeHttp = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
    await handler.close().catch(() => {});
  };

  const address = httpServer.address() as AddressInfo | null;
  if (!address || typeof address === "string") {
    await closeHttp();
    throw new Error("control MCP failed to bind a port");
  }
  const base = `http://${HOST}:${address.port}`;
  const url = `${base}${MCP_PATH}`;
  const apiUrl = `${base}${TASK_API_PATH}`;
  const runtime: ControlRuntime = {
    protocol: 1,
    pid: process.pid,
    url,
    apiUrl,
    token,
    auth,
    version: opts.version,
    startedAt: Date.now(),
  };
  try {
    writeControlRuntime(opts.dataDir, runtime);
  } catch (e) {
    await closeHttp();
    throw e;
  }
  opts.log(
    "info",
    `control MCP listening on ${url} (runtime: control-mcp.json${auth ? "" : ", auth off"})`,
  );

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    removeControlRuntime(opts.dataDir, runtime.token);
    await closeHttp();
  };

  return { url, port: address.port, runtime, close };
}
