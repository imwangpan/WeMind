/**
 * 记忆导出：SQLite 是唯一真相，这里只生成只读快照（Markdown / JSON / JSONL）。
 * 导出不含 user_id；字段与设计文档 §7 对齐，输出排序固定，便于 diff 与脚本处理。
 */

import fs from "node:fs";
import path from "node:path";

import { resolveScopeFilter } from "./scope.js";
import type { MemoryStore } from "./store.js";
import type { MemoryRecord, MemoryVersionRecord } from "./types.js";

export type MemoryExportFormat = "md" | "json" | "jsonl";

export type MemoryExportOptions = {
  format?: MemoryExportFormat;
  scope?: string;
  cwd?: string;
  status?: string;
  kind?: string;
  history?: boolean;
  limit?: number;
  account?: string;
  now?: number;
};

export type MemoryExportResult = {
  format: MemoryExportFormat;
  count: number;
  text: string;
  filters: {
    scope: string;
    status: string;
    kind?: string;
    history: boolean;
    limit?: number;
  };
};

type ExportedMemory = {
  id: string;
  text: string;
  kind: string;
  scope: string;
  status: string;
  origin: string;
  why: string;
  supersededBy?: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  evidence: Array<{
    sessionId?: string | null;
    turnId?: number | null;
    quote: string;
    sourceAt?: number | null;
    verified: boolean;
  }>;
  versions?: Array<{
    version: number;
    op: string;
    actor: string;
    jobId?: string | null;
    reason?: string | null;
    createdAt: number;
    before?: unknown;
    after?: unknown;
  }>;
};

function parseList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

function iso(ms: number): string {
  // 本机时间可读格式（不用 UTC 的 Z，导出给用户看）。
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function sortMemories(list: MemoryRecord[]): MemoryRecord[] {
  return [...list].sort(
    (a, b) =>
      a.scope.localeCompare(b.scope) ||
      a.kind.localeCompare(b.kind) ||
      b.updated_at - a.updated_at ||
      a.id.localeCompare(b.id),
  );
}

function toExported(rec: MemoryRecord, versions?: MemoryVersionRecord[]): ExportedMemory {
  const out: ExportedMemory = {
    id: rec.id,
    text: rec.text,
    kind: rec.kind,
    scope: rec.scope,
    status: rec.status,
    origin: rec.origin,
    why: rec.why,
    ...(rec.superseded_by ? { supersededBy: rec.superseded_by } : {}),
    version: rec.version,
    createdAt: rec.created_at,
    updatedAt: rec.updated_at,
    evidence: rec.evidence.map((e) => ({
      ...(e.session_id ? { sessionId: e.session_id } : {}),
      ...(e.turn_id != null ? { turnId: e.turn_id } : {}),
      quote: e.quote,
      ...(e.source_at != null ? { sourceAt: e.source_at } : {}),
      verified: !!e.verified,
    })),
  };
  if (versions) {
    out.versions = versions.map((v) => {
      let before: unknown;
      let after: unknown;
      try {
        before = v.before_json ? JSON.parse(v.before_json) : null;
      } catch {
        before = v.before_json;
      }
      try {
        after = JSON.parse(v.after_json);
      } catch {
        after = v.after_json;
      }
      return {
        version: v.version,
        op: v.op,
        actor: v.actor,
        ...(v.job_id ? { jobId: v.job_id } : {}),
        ...(v.reason ? { reason: v.reason } : {}),
        createdAt: v.created_at,
        ...(before !== undefined ? { before } : {}),
        after,
      };
    });
  }
  return out;
}

function mdEscape(text: string): string {
  // 只做最少的 Markdown 安全处理：正文按原样展示，但避免出现未闭合的 HTML 注释/标签。
  return text
    .replace(/\r\n/g, "\n")
    .replace(/<!--|-->/g, (m) => `\`${m}\``)
    .replace(/<\/?[a-zA-Z][^>]*>/g, (m) => `\`${m}\``);
}

function renderMarkdown(
  memories: ExportedMemory[],
  opts: {
    account?: string;
    exportedAt: number;
    scope: string;
    status: string;
    kind?: string;
    history: boolean;
  },
): string {
  const lines: string[] = [];
  lines.push("# WeMind 记忆导出", "");
  lines.push(`- 导出时间：${iso(opts.exportedAt)}`);
  if (opts.account) lines.push(`- 账号：${opts.account}`);
  lines.push(
    `- 筛选：scope=${opts.scope}，status=${opts.status}${opts.kind ? `，kind=${opts.kind}` : ""}${opts.history ? "，含版本历史" : ""}`,
  );
  lines.push(`- 条数：${memories.length}`, "");
  if (!memories.length) {
    lines.push("（没有符合条件的记忆）");
    return `${lines.join("\n")}\n`;
  }
  const scopes = [...new Set(memories.map((m) => m.scope))];
  for (const scope of scopes) {
    lines.push(`## 作用域：${scope}`, "");
    const inScope = memories.filter((m) => m.scope === scope);
    const kinds = [...new Set(inScope.map((m) => m.kind))];
    for (const kind of kinds) {
      lines.push(`### ${kind}`, "");
      for (const m of inScope.filter((x) => x.kind === kind)) {
        lines.push(`#### ${m.id} · ${m.status} · ${m.origin}`);
        lines.push("");
        lines.push(mdEscape(m.text));
        lines.push("");
        lines.push(`- 为什么：${mdEscape(m.why)}`);
        lines.push(`- 版本：v${m.version}，更新于 ${iso(m.updatedAt)}`);
        if (m.supersededBy) lines.push(`- 被替代：${m.supersededBy}`);
        if (m.evidence.length) {
          lines.push("- 出处：");
          for (const e of m.evidence) {
            const meta = [
              e.sessionId ? `会话 ${e.sessionId}` : "",
              e.turnId != null ? `回合 #${e.turnId}` : "",
              e.verified ? "已校验" : "未校验",
            ]
              .filter(Boolean)
              .join(" / ");
            lines.push(
              `  - “${mdEscape(e.quote).replace(/\n/g, " ")}”${meta ? `（${meta}）` : ""}`,
            );
          }
        }
        if (m.versions?.length) {
          lines.push("- 版本摘要：");
          for (const v of m.versions)
            lines.push(
              `  - v${v.version} ${v.op} · ${iso(v.createdAt)}${v.reason ? ` · ${mdEscape(v.reason)}` : ""}`,
            );
        }
        lines.push("");
      }
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

/** 纯渲染：不碰文件系统，方便 CLI `--out -` 与测试。 */
export function renderMemoryExport(
  store: MemoryStore,
  opts: MemoryExportOptions = {},
): MemoryExportResult {
  const format = opts.format ?? "md";
  const history = opts.history === true;
  const filter = resolveScopeFilter(opts.scope ?? "all", opts.cwd);
  let scopes: string[] | undefined;
  if (filter.kind === "one") scopes = [filter.scope];
  else if (filter.kind === "set") scopes = filter.scopes;
  const statuses = parseList(opts.status);
  const kinds = parseList(opts.kind);
  // 默认只导出 active + candidate；--history 才默认包含全部状态（设计 §7.2）。
  const statusFilter = statuses ?? (history ? undefined : ["active", "candidate"]);
  if (statusFilter?.includes("all")) {
    /* 所有状态 */
  }
  const all = store.listMemories({
    ...(scopes ? { scope: scopes } : {}),
    ...(statusFilter && !statusFilter.includes("all") ? { status: statusFilter } : {}),
    ...(kinds ? { kind: kinds } : {}),
    limit: opts.limit && opts.limit > 0 ? opts.limit : undefined,
    order: "updated",
  });
  const memories = sortMemories(all);
  const exported = memories.map((m) =>
    toExported(m, history ? store.getVersions(m.id) : undefined),
  );
  const now = opts.now ?? Date.now();
  const statusLabel =
    statusFilter && !statusFilter.includes("all")
      ? statusFilter.join(",")
      : history
        ? "all（含历史）"
        : "active,candidate";
  const filters = {
    scope:
      filter.kind === "all"
        ? "all"
        : filter.kind === "one"
          ? filter.scope
          : filter.scopes.join(","),
    status: statusLabel,
    ...(opts.kind ? { kind: opts.kind } : {}),
    history,
    ...(opts.limit ? { limit: opts.limit } : {}),
  };
  if (format === "md") {
    return {
      format,
      count: memories.length,
      text: renderMarkdown(exported, {
        account: opts.account,
        exportedAt: now,
        scope: filters.scope,
        status: filters.status,
        kind: opts.kind,
        history,
      }),
      filters,
    };
  }
  const payload = {
    formatVersion: 1,
    exportedAt: new Date(now).toISOString(),
    ...(opts.account ? { account: opts.account } : {}),
    filters,
    counts: {
      total: memories.length,
      byStatus: memories.reduce<Record<string, number>>((acc, m) => {
        acc[m.status] = (acc[m.status] ?? 0) + 1;
        return acc;
      }, {}),
      byKind: memories.reduce<Record<string, number>>((acc, m) => {
        acc[m.kind] = (acc[m.kind] ?? 0) + 1;
        return acc;
      }, {}),
    },
    memories: exported,
  };
  if (format === "json") {
    return {
      format,
      count: memories.length,
      text: `${JSON.stringify(payload, null, 2)}\n`,
      filters,
    };
  }
  const lines = exported.map((m) => JSON.stringify(m));
  return {
    format,
    count: memories.length,
    text: lines.length ? `${lines.join("\n")}\n` : "",
    filters,
  };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 默认导出文件名：`<YYYY-MM-DDTHHmm>-memories.<ext>`，冲突加 -2、-3。 */
export function defaultMemoryExportPath(
  exportDir: string,
  format: MemoryExportFormat,
  now: number = Date.now(),
): string {
  fs.mkdirSync(exportDir, { recursive: true });
  const d = new Date(now);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}`;
  const ext = format === "md" ? "md" : format === "json" ? "json" : "jsonl";
  let candidate = path.join(exportDir, `${stamp}-memories.${ext}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(exportDir, `${stamp}-memories-${n}.${ext}`);
    n += 1;
  }
  return candidate;
}

/** 原子写文件（同目录临时文件 + rename）。 */
export function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, "utf-8");
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function writeMemoryExport(
  store: MemoryStore,
  dir: string,
  opts: MemoryExportOptions & { out?: string },
): MemoryExportResult & { path?: string; bytes: number } {
  const rendered = renderMemoryExport(store, opts);
  if (opts.out === "-") return { ...rendered, bytes: Buffer.byteLength(rendered.text, "utf-8") };
  const target = opts.out ? opts.out : defaultMemoryExportPath(dir, rendered.format, opts.now);
  writeFileAtomic(target, rendered.text);
  return {
    ...rendered,
    path: target,
    bytes: Buffer.byteLength(rendered.text, "utf-8"),
  };
}
