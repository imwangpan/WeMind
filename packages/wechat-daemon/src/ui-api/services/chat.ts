import { DATA_DIR } from "@wemind/wechat-ilink-core";

import { exportHistory, type ExportFormat } from "../../history/export.js";
import {
  chatStats,
  getTurn,
  listSessions,
  listTurns,
  openHistoryForRead,
  resolveSessionId,
  type SessionCursor,
} from "../../history/query.js";
import { searchTurns } from "../../history/search.js";
import type { SearchOptions, SearchResult } from "../../history/search.js";
import { UiApiError } from "../errors.js";

/** 单次导出的软上限：超过就要求用户缩小时间范围。 */
const MAX_EXPORT_BYTES = 100 * 1024 * 1024;

const DEFAULT_EXPORT_LIMIT = 10_000;

/**
 * 所有 /chat/* 共用的入口：库文件不存在（还没记录过任何一轮）时直接给出空结果，
 * 不要顺手建一个空库——否则「记录关闭」的用户也会看到凭空出现的 chat.db。
 */
function withStore<T>(
  dataDir: string,
  fallback: T | (() => T),
  fn: (store: NonNullable<ReturnType<typeof openHistoryForRead>>) => T,
): T {
  const store = openHistoryForRead(dataDir);
  if (!store) return typeof fallback === "function" ? (fallback as () => T)() : fallback;
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export function listChatSessions(
  dataDir: string,
  opts: {
    userId?: string;
    agent?: string;
    limit?: number;
    cursor?: SessionCursor;
  } = {},
): {
  items: ReturnType<typeof listSessions>["items"];
  nextCursor?: string;
  total: number;
} {
  const empty = { items: [], nextCursor: undefined, total: 0 };
  return withStore(dataDir, empty, (store) => {
    const page = listSessions(store, opts);
    return { ...page, total: chatStats(store, opts.userId).sessions };
  });
}

export function listChatTurns(
  dataDir: string,
  opts: {
    userId?: string;
    sessionId?: string;
    shortId?: number;
    limit?: number;
    cursor?: number;
  },
): {
  sessionId?: string;
  items: ReturnType<typeof listTurns>["items"];
  nextCursor?: number;
} {
  return withStore<{
    sessionId?: string;
    items: ReturnType<typeof listTurns>["items"];
    nextCursor?: number;
  }>(
    dataDir,
    // 库还没建说明一轮都没记过，这时任何会话 id 都不存在，直接 404 而不是空列表。
    () => {
      throw new UiApiError(404, "SESSION_NOT_FOUND", "没有这个会话；可能已被保留策略清理。");
    },
    (store) => {
      const sessionId = requireSessionId(store, opts);
      const page = listTurns(store, {
        sessionId,
        userId: opts.userId,
        limit: opts.limit,
        cursor: opts.cursor,
      });
      return { sessionId, ...page };
    },
  );
}

/** 会话必须真在库里：用户可能点了一个已被保留策略清掉的旧链接，得给 404 而不是空列表。 */
function requireSessionId(
  store: NonNullable<ReturnType<typeof openHistoryForRead>>,
  opts: { userId?: string; sessionId?: string; shortId?: number },
): string {
  const sessionId = resolveSessionId(store, opts);
  const exists = sessionId
    ? store.query<{ session_id: string }>(
        `SELECT session_id FROM chat_sessions WHERE session_id = ?${opts.userId ? " AND user_id = ?" : ""}`,
        ...(opts.userId ? [sessionId, opts.userId] : [sessionId]),
      )[0]
    : undefined;
  if (!sessionId || !exists) {
    throw new UiApiError(404, "SESSION_NOT_FOUND", "没有这个会话；可能已被保留策略清理。");
  }
  return sessionId;
}

export function getChatTurn(
  dataDir: string,
  id: number,
  opts: { maxEvents?: number; userId?: string } = {},
): NonNullable<ReturnType<typeof getTurn>> {
  const turn = withStore(dataDir, undefined, (store) => getTurn(store, id, opts));
  if (!turn)
    throw new UiApiError(404, "TURN_NOT_FOUND", `没有 ${id} 号回合；可能已被保留策略清理。`);
  return turn;
}

export function searchChat(
  dataDir: string,
  opts: { q: string } & Omit<SearchOptions, "query">,
): SearchResult {
  const q = opts.q.trim();
  if (!q) throw new UiApiError(400, "BAD_QUERY", "q 不能为空。");
  return withStore<SearchResult>(dataDir, { mode: "none", hits: [] }, (store) =>
    searchTurns(store, { ...opts, query: q }),
  );
}

export function getChatStats(dataDir: string, opts: { userId?: string } = {}) {
  return withStore(
    dataDir,
    { sessions: 0, turns: 0, events: 0, dbBytes: 0, byAgent: [], byStatus: [] },
    (store) => chatStats(store, opts.userId),
  );
}

export type ChatExportPayload = {
  contentType: string;
  body: string;
  filename: string;
  turns: number;
  bytes: number;
};

/** 导出成 md / jsonl / csv，直接作为附件下载（不落临时文件）。 */
export function exportChat(
  dataDir: string,
  opts: {
    format?: ExportFormat;
    userId?: string;
    sessionId?: string;
    shortId?: number;
    since?: number;
    limit?: number;
  } = {},
): ChatExportPayload {
  const format: ExportFormat = opts.format ?? "md";
  if (!["md", "jsonl", "csv"].includes(format)) {
    throw new UiApiError(400, "BAD_FORMAT", "format 只能是 md、jsonl 或 csv。");
  }
  const emptyContent = (format: ExportFormat): ChatExportPayload => {
    const body =
      format === "md"
        ? "# 聊天记录\n\n（这个范围内没有记录）\n"
        : format === "csv"
          ? CSV_HEADER_LINE
          : "";
    return {
      contentType: CONTENT_TYPES[format],
      body,
      filename: `聊天记录.${format}`,
      turns: 0,
      bytes: Buffer.byteLength(body, "utf-8"),
    };
  };

  return withStore<ChatExportPayload>(dataDir, emptyContent(format), (store) => {
    const hasSessionRef = Boolean(opts.sessionId || opts.shortId);
    const sessionId = hasSessionRef ? requireSessionId(store, opts) : undefined;
    let result: ReturnType<typeof exportHistory>;
    try {
      result = exportHistory(store, {
        format,
        out: "",
        userId: opts.userId,
        sessionId,
        from: opts.since,
        maxTurns: Math.min(opts.limit ?? DEFAULT_EXPORT_LIMIT, DEFAULT_EXPORT_LIMIT * 10),
        dryRun: true,
        // 边拼边限字节：拼完再量时已经把一个超大库塞进内存了。
        maxBytes: MAX_EXPORT_BYTES,
      });
    } catch (e) {
      if (e instanceof Error && /字节上限/.test(e.message))
        throw new UiApiError(413, "EXPORT_TOO_LARGE", "这批记录太大，缩小范围或按会话导出。");
      throw e;
    }
    if (result.bytes > MAX_EXPORT_BYTES) {
      throw new UiApiError(413, "EXPORT_TOO_LARGE", "这批记录太大，缩小时间范围或按会话导出。");
    }
    return {
      contentType: CONTENT_TYPES[format],
      body: result.text ?? "",
      filename: result.filename ?? "聊天记录",
      turns: result.turns,
      bytes: result.bytes,
    };
  });
}

const CONTENT_TYPES: Record<ExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  jsonl: "application/x-ndjson; charset=utf-8",
  csv: "text/csv; charset=utf-8",
};

/** 空库时也要给个能打开的 CSV：只有表头。 */
const CSV_HEADER_LINE =
  "回合,会话,会话标题,时间,耗时ms,Agent,来源,任务号,状态,错误,输入,输出,输出字数,用量,事件数\n";

export function chatDataDir(dataDir: string | undefined): string {
  return dataDir ?? DATA_DIR;
}
