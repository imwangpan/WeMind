import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  allowedHost,
  allowedOrigin,
  bearerToken,
  newUiToken,
  removeUiRuntime,
  tokenEquals,
  uiApiEnabled,
  uiAuthEnabled,
  uiPort,
  writeUiRuntime,
} from "./auth.js";
import { UiApiError } from "./errors.js";
import { routeApi, type ApiContext } from "./routes.js";
import { UI_API_VERSION, type UiRuntime } from "./types.js";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;

export type UiApiLogger = {
  info: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
};

export type UiApiOptions = {
  dataDir: string;
  accountKey: string;
  owner: string;
  version: string;
  log: UiApiLogger;
  onTaskStopped?: (id: number) => void;
};

export type UiApiHandle = {
  url: string;
  port: number;
  runtime: UiRuntime;
  close: () => Promise<void>;
};

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function writeRaw(
  res: http.ServerResponse,
  status: number,
  raw: { contentType: string; body: string; filename?: string },
): void {
  const headers: Record<string, string | number> = {
    "content-type": raw.contentType,
    "content-length": Buffer.byteLength(raw.body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (raw.filename)
    headers["content-disposition"] =
      `attachment; filename*=UTF-8''${encodeURIComponent(raw.filename)}`;
  res.writeHead(status, headers);
  res.end(raw.body);
}

function fail(res: http.ServerResponse, status: number, code: string, message: string): void {
  writeJson(res, status, {
    ok: false,
    error: { code, message },
    version: UI_API_VERSION,
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) reject(new UiApiError(413, "BODY_TOO_LARGE", "请求体超过 1MB。"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

export async function startUiApiServer(opts: UiApiOptions): Promise<UiApiHandle | null> {
  if (!uiApiEnabled()) return null;
  const token = newUiToken();
  const authRequired = uiAuthEnabled();
  const ctx: ApiContext = {
    dataDir: opts.dataDir,
    accountKey: opts.accountKey,
    owner: opts.owner,
    version: opts.version,
    onTaskStopped: opts.onTaskStopped,
  };

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (!allowedHost(req.headers.host)) {
      fail(res, 403, "BAD_HOST", "只允许从本机访问。");
      return;
    }
    if (!allowedOrigin(req.headers.origin, authRequired)) {
      fail(res, 403, "BAD_ORIGIN", "拒绝跨站请求。");
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", `http://${HOST}`);
    } catch {
      fail(res, 400, "BAD_URL", "请求地址不合法。");
      return;
    }
    const isHealth = url.pathname === "/api/v1/health";
    if (!isHealth && authRequired) {
      const got = bearerToken(req.headers.authorization);
      if (!got || !tokenEquals(got, token)) {
        fail(
          res,
          401,
          "UNAUTHORIZED",
          "缺少或无效的 Bearer token。读 <账号目录>/ui.json 里的 token。",
        );
        return;
      }
    }
    if (req.method === "OPTIONS") {
      fail(res, 405, "METHOD_NOT_ALLOWED", "不支持 OPTIONS；本机 API 不返回 CORS 头。");
      return;
    }
    try {
      let body: unknown = undefined;
      if (req.method === "POST" || req.method === "PATCH") {
        const raw = await readBody(req);
        if (raw.trim()) {
          try {
            body = JSON.parse(raw);
          } catch {
            throw new UiApiError(400, "BAD_JSON", "请求体必须是 JSON。");
          }
        }
      }
      const result = routeApi(ctx, {
        method: req.method ?? "GET",
        pathname: url.pathname,
        query: url.searchParams,
        body,
      });
      if ("raw" in result) {
        writeRaw(res, result.status, result.raw);
        return;
      }
      writeJson(res, result.status, {
        ok: true,
        data: await result.data,
        version: UI_API_VERSION,
      });
    } catch (error) {
      if (error instanceof UiApiError) {
        if (error.allow) res.setHeader("Allow", error.allow);
        fail(res, error.status, error.code, error.message);
        return;
      }
      opts.log.warn("本地 UI API 处理失败:", error);
      fail(res, 500, "INTERNAL_ERROR", "daemon 处理请求时出错，看 daemon.log。");
    }
  };

  const server = http.createServer((req, res) => {
    void handler(req, res).catch((error) => {
      opts.log.warn("本地 UI API 未捕获错误:", error);
      if (!res.headersSent) fail(res, 500, "INTERNAL_ERROR", "daemon 处理请求时出错。");
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(uiPort(), HOST);
  });

  const address = server.address() as AddressInfo | null;
  if (!address) {
    server.close();
    throw new Error("本地 UI API 没有拿到监听地址。");
  }
  const port = address.port;
  const runtime: UiRuntime = {
    version: 1,
    pid: process.pid,
    port,
    token,
    startedAt: new Date().toISOString(),
  };
  try {
    writeUiRuntime(opts.dataDir, runtime);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }

  let closed = false;
  return {
    url: `http://${HOST}:${port}/api/v1`,
    port,
    runtime,
    close: async () => {
      if (closed) return;
      closed = true;
      removeUiRuntime(opts.dataDir, token);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
