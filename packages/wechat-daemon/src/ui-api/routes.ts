import { UiApiError } from "./errors.js";
import { parseSessionCursor } from "../history/query.js";
import {
  exportChat,
  getChatStats,
  getChatTurn,
  listChatSessions,
  listChatTurns,
  searchChat,
} from "./services/chat.js";
import { getConfigSummary } from "./services/config.js";
import { updateConfig } from "./services/config-edit.js";
import { getTheme, updateTheme } from "./services/theme.js";
import { tailLogs } from "./services/logs.js";
import { getOverview } from "./services/overview.js";
import { getTaskDetail, listTaskRows, retryTaskById, stopTaskById } from "./services/tasks.js";
import { UI_API_VERSION } from "./types.js";

export type ApiContext = {
  dataDir: string;
  accountKey: string;
  owner: string;
  version: string;
  onTaskStopped?: (id: number) => void;
};

export type RouteRequest = {
  method: string;
  pathname: string;
  query: URLSearchParams;
  body: unknown;
};

export type RouteResult =
  | { status: number; data: unknown }
  /** 直接下传的文件（导出用）：不经过 JSON 包装，带 Content-Disposition。 */
  | {
      status: number;
      raw: { contentType: string; body: string; filename?: string };
    };

const TASK_STATUSES = new Set(["pending", "running", "waiting", "interrupted", "on_computer"]);

function parseId(raw: string | undefined): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0)
    throw new UiApiError(400, "INVALID_TASK_ID", "任务编号必须是正整数。");
  return id;
}

function parseLimit(raw: string | null, max = 500): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new UiApiError(400, "INVALID_LIMIT", `limit 必须是 1..${max} 的整数。`);
  }
  return n;
}

/** 游标/时间戳这类「要么没有、要么非负整数」的参数；非法直接 400，不要静默当成没传。 */
function parseCursor(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new UiApiError(400, "INVALID_CURSOR", "cursor/shortId/since/days 必须是非负整数。");
  }
  return n;
}

/** 会话游标是字符串，非法值必须 400（不能静默当成「没传」直接回第一页）。 */
function parseSessionCursorArg(raw: string | null): ReturnType<typeof parseSessionCursor> {
  if (raw === null || raw === "") return undefined;
  const cursor = parseSessionCursor(raw);
  if (!cursor)
    throw new UiApiError(
      400,
      "INVALID_CURSOR",
      "cursor 必须是 `lastUsedAt:shortId`（如 1700000000000:3）。",
    );
  return cursor;
}

function parseStatus(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!TASK_STATUSES.has(raw)) {
    throw new UiApiError(
      400,
      "INVALID_STATUS",
      "status 只能是 pending/running/waiting/interrupted/on_computer。",
    );
  }
  return raw;
}

/**
 * 路径按 `/` 切段后逐段解码。非法百分号编码（`%E0%A4%A` 这类）别让 `decodeURIComponent` 的 URIError
 * 溢成 500：那是客户端发错了请求，回 400。
 */
function segments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        throw new UiApiError(400, "BAD_PATH", "路径里有非法的百分号编码；接口目录：GET /api/v1。");
      }
    });
}

/** 路由目录：与被实现的接口共用一份，避免「目录里写有、实际不存在」。路径里 `:参数` 只作展示。 */
export const UI_API_ROUTES: ReadonlyArray<{
  method: string;
  path: string;
  description: string;
}> = [
  { method: "GET", path: "/api/v1", description: "接口目录（本响应）" },
  { method: "GET", path: "/api/v1/health", description: "daemon 存活、版本、pid、uptime" },
  { method: "GET", path: "/api/v1/overview", description: "总览：账号、大脑、任务计数" },
  { method: "GET", path: "/api/v1/tasks", description: "任务列表（status、limit 可选）" },
  { method: "GET", path: "/api/v1/tasks/:id", description: "单个任务详情" },
  { method: "POST", path: "/api/v1/tasks/:id/stop", description: "停止任务" },
  { method: "POST", path: "/api/v1/tasks/:id/retry", description: "重试任务" },
  { method: "GET", path: "/api/v1/logs", description: "daemon 日志尾部（tail、errors 可选）" },
  { method: "GET", path: "/api/v1/tui-theme", description: "读 TUI 主题" },
  { method: "PATCH", path: "/api/v1/tui-theme", description: "改 TUI 主题" },
  { method: "GET", path: "/api/v1/config", description: "读配置摘要" },
  { method: "PATCH", path: "/api/v1/config", description: "改配置" },
  { method: "GET", path: "/api/v1/chat/sessions", description: "会话列表" },
  { method: "GET", path: "/api/v1/chat/turns", description: "回合列表" },
  { method: "GET", path: "/api/v1/chat/turns/:id", description: "单个回合" },
  { method: "GET", path: "/api/v1/chat/search", description: "搜聊天记录" },
  { method: "GET", path: "/api/v1/chat/stats", description: "聊天记录统计" },
  { method: "GET", path: "/api/v1/chat/export", description: "导出聊天记录（md/jsonl/csv）" },
];

function templateMatches(template: string, pathname: string): boolean {
  const t = segments(template);
  const p = segments(pathname);
  if (t.length !== p.length) return false;
  return t.every((part, i) => part.startsWith(":") || part === p[i]);
}

/** 路径存在但方法不对时，回 405 + Allow，而不是一律 404。 */
function methodNotAllowed(pathname: string, method: string): UiApiError | null {
  const known = UI_API_ROUTES.filter((r) => templateMatches(r.path, pathname));
  if (!known.length) return null;
  const allow = [...new Set(known.map((r) => r.method))].join(", ");
  return new UiApiError(
    405,
    "METHOD_NOT_ALLOWED",
    `${method} 不支持；这个路径只接受 ${allow}。完整目录：GET /api/v1`,
    allow,
  );
}

export function routeApi(ctx: ApiContext, req: RouteRequest): RouteResult {
  const parts = segments(req.pathname);
  if (parts[0] !== "api" || parts[1] !== "v1") {
    throw new UiApiError(404, "NOT_FOUND", "没有这个接口。");
  }
  const [, , resource, id, action] = parts;

  if (!resource && parts.length === 2 && req.method === "GET") {
    return {
      status: 200,
      data: {
        apiVersion: UI_API_VERSION,
        version: ctx.version,
        routes: UI_API_ROUTES,
      },
    };
  }

  if (resource === "health" && parts.length === 3 && req.method === "GET") {
    return {
      status: 200,
      data: {
        ok: true,
        version: ctx.version,
        apiVersion: UI_API_VERSION,
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
      },
    };
  }

  if (resource === "overview" && parts.length === 3 && req.method === "GET") {
    return { status: 200, data: getOverview(ctx) };
  }

  if (resource === "tasks" && parts.length === 3 && req.method === "GET") {
    return {
      status: 200,
      data: listTaskRows(ctx.owner, ctx.dataDir, {
        status: parseStatus(req.query.get("status")),
        limit: parseLimit(req.query.get("limit")),
      }),
    };
  }

  if (resource === "tasks" && parts.length === 4 && req.method === "GET") {
    const task = getTaskDetail(ctx.owner, parseId(id), ctx.dataDir);
    if (!task) throw new UiApiError(404, "TASK_NOT_FOUND", `没有 #${id} 号任务。`);
    return { status: 200, data: task };
  }

  if (resource === "tasks" && parts.length === 5 && req.method === "POST" && action === "stop") {
    return {
      status: 200,
      data: stopTaskById(ctx.owner, parseId(id), ctx.dataDir, ctx.onTaskStopped),
    };
  }

  if (resource === "tasks" && parts.length === 5 && req.method === "POST" && action === "retry") {
    return {
      status: 200,
      data: retryTaskById(ctx.owner, parseId(id), ctx.dataDir),
    };
  }

  if (resource === "logs" && parts.length === 3 && req.method === "GET") {
    const tail = Number(req.query.get("tail") ?? 200);
    const errorsOnly = req.query.get("errors") === "1" || req.query.get("errors") === "true";
    return {
      status: 200,
      data: tailLogs(ctx.dataDir, { lines: tail, errorsOnly }),
    };
  }

  if (resource === "tui-theme" && parts.length === 3 && req.method === "GET") {
    return { status: 200, data: getTheme(ctx.dataDir) };
  }

  if (resource === "tui-theme" && parts.length === 3 && req.method === "PATCH") {
    return { status: 200, data: updateTheme(ctx.dataDir, req.body) };
  }

  if (resource === "config" && parts.length === 3 && req.method === "GET") {
    return { status: 200, data: getConfigSummary(ctx.dataDir) };
  }

  if (resource === "config" && parts.length === 3 && req.method === "PATCH") {
    return { status: 200, data: updateConfig(ctx.dataDir, req.body) };
  }

  // ---- 聊天记录（只读：记录在写路径里落库，API 一律不改库）----
  if (
    resource === "chat" &&
    parts.length === 4 &&
    parts[3] === "sessions" &&
    req.method === "GET"
  ) {
    return {
      status: 200,
      data: listChatSessions(ctx.dataDir, {
        userId: ctx.owner,
        agent: req.query.get("agent") ?? undefined,
        limit: parseLimit(req.query.get("limit"), 100),
        cursor: parseSessionCursorArg(req.query.get("cursor")),
      }),
    };
  }

  if (resource === "chat" && parts.length === 4 && parts[3] === "turns" && req.method === "GET") {
    return {
      status: 200,
      data: listChatTurns(ctx.dataDir, {
        userId: ctx.owner,
        sessionId: req.query.get("sessionId") ?? undefined,
        shortId: parseCursor(req.query.get("shortId")),
        limit: parseLimit(req.query.get("limit"), 100),
        cursor: parseCursor(req.query.get("cursor")),
      }),
    };
  }

  if (resource === "chat" && parts.length === 5 && parts[3] === "turns" && req.method === "GET") {
    return {
      status: 200,
      data: getChatTurn(ctx.dataDir, parseId(parts[4]), { userId: ctx.owner }),
    };
  }

  if (resource === "chat" && parts.length === 4 && parts[3] === "search" && req.method === "GET") {
    return {
      status: 200,
      data: searchChat(ctx.dataDir, {
        q: req.query.get("q") ?? "",
        userId: ctx.owner,
        sessionId: req.query.get("sessionId") ?? undefined,
        days: parseCursor(req.query.get("days")),
        limit: parseLimit(req.query.get("limit"), 100),
        fuzzy: req.query.get("fuzzy") === "1" || req.query.get("fuzzy") === "true",
      }),
    };
  }

  if (resource === "chat" && parts.length === 4 && parts[3] === "stats" && req.method === "GET") {
    return {
      status: 200,
      data: getChatStats(ctx.dataDir, { userId: ctx.owner }),
    };
  }

  if (resource === "chat" && parts.length === 4 && parts[3] === "export" && req.method === "GET") {
    const fmt = req.query.get("format") ?? "md";
    if (fmt !== "md" && fmt !== "jsonl" && fmt !== "csv") {
      throw new UiApiError(400, "BAD_FORMAT", "format 只能是 md、jsonl 或 csv。");
    }
    const out = exportChat(ctx.dataDir, {
      format: fmt,
      userId: ctx.owner,
      sessionId: req.query.get("sessionId") ?? undefined,
      shortId: parseCursor(req.query.get("shortId")),
      since: parseCursor(req.query.get("since")),
      limit: parseLimit(req.query.get("limit"), 100),
    });
    return { status: 200, raw: out };
  }

  const methodError = methodNotAllowed(req.pathname, req.method);
  if (methodError) throw methodError;
  throw new UiApiError(404, "NOT_FOUND", "没有这个接口；完整目录：GET /api/v1。");
}
