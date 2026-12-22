/**
 * 记忆系统的控制 MCP 工具：wemind_memory_list/search/show/save/forget/export。
 * 不暴露 purge / rollback；导出只能落到账号 memory/export 目录，由 wemind_attach_file 发文件。
 */

import fs from "node:fs";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { memoryServiceFor } from "../../memory/service.js";
import { memoryDbPath } from "../../memory/store.js";
import { listTasks } from "../../tasks/task-manager.js";
import type { ControlToolDeps } from "./tools.js";

const MEMORY_SCOPE = z
  .string()
  .trim()
  .optional()
  .describe(
    "auto (default: global + current project) | all | global | project | project:<key>. Cross-project experience: scope=all.",
  );
const MEMORY_KIND = z
  .string()
  .trim()
  .optional()
  .describe("preference | rule | fact | profile | reference | procedure | episode");
const MEMORY_STATUS = z
  .string()
  .trim()
  .optional()
  .describe("Default active for search; list default active,candidate. Comma-separated or all.");
const MEMORY_CWD = z
  .string()
  .trim()
  .optional()
  .describe(
    "Project directory used to resolve auto/project scope. Pass the current workspace path when available.",
  );

function ok(text: string, data: unknown) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: { schemaVersion: 1, ok: true, data },
  };
}

function fail(code: string, message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    structuredContent: { schemaVersion: 1, ok: false, error: { code, message, retryable: false } },
    isError: true,
  };
}

function clip(s: string, max = 120): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function registerMemoryTools(server: McpServer, deps: ControlToolDeps): void {
  const defaultCwd = (): string => {
    if (deps.fromTaskId !== undefined) {
      const t = listTasks(deps.owner).find((x) => x.id === deps.fromTaskId);
      if (t?.cwd) return t.cwd;
    }
    const dynamic = typeof deps.memoryCwd === "function" ? deps.memoryCwd() : deps.memoryCwd;
    return dynamic || process.cwd();
  };
  const memoryWritable = (): boolean => {
    const v = typeof deps.memoryEnabled === "function" ? deps.memoryEnabled() : deps.memoryEnabled;
    return v ?? true;
  };
  const withService = <T>(fn: (svc: ReturnType<typeof memoryServiceFor>) => T): T => {
    const svc = memoryServiceFor(deps.dataDir, path.basename(deps.dataDir));
    try {
      return fn(svc);
    } finally {
      svc.close();
    }
  };
  const dbExists = (): boolean => fs.existsSync(memoryDbPath(deps.dataDir));

  server.registerTool(
    "wemind_memory_search",
    {
      title: "Search WeMind long-term memory",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      description:
        'Search this account\'s long-term memory. Default scope="auto" = global + current project; use scope="all" to find experience from other projects. Returns active memories by default. Pass cwd (workspace path) when known. CLI equivalent: `wemind memory search <query>`.',
      inputSchema: z
        .object({
          query: z.string().trim().min(1).describe("Keywords to search."),
          scope: MEMORY_SCOPE,
          kind: MEMORY_KIND,
          status: MEMORY_STATUS,
          limit: z.number().int().min(1).max(30).optional().describe("Default 10, max 30."),
          cwd: MEMORY_CWD,
        })
        .strict(),
    },
    async ({ query, scope, kind, status, limit, cwd }) => {
      try {
        if (!dbExists()) {
          return ok("还没有记忆库（尚无保存或整理过的记忆）。", {
            items: [],
            scope: scope ?? "auto",
            note: "记忆库为空",
          });
        }
        const result = withService((svc) =>
          svc.search({
            query,
            scope: scope ?? "auto",
            ...(kind ? { kind } : {}),
            status: status ?? "active",
            limit: limit ?? 10,
            cwd: cwd ?? defaultCwd(),
          }),
        );
        const items = result.items.map((r) => ({
          id: r.id,
          text: r.text,
          kind: r.kind,
          scope: r.scope,
          status: r.status,
          origin: r.origin,
          why: r.why,
          version: r.version,
          updated_at: r.updated_at,
          evidence: r.evidence.slice(0, 3),
        }));
        const text = items.length
          ? items
              .map(
                (r) =>
                  `- [${r.id}] (${r.kind}/${r.scope}/${r.status}) ${r.text}\n  为什么：${r.why} · 更新 ${new Date(r.updated_at).toISOString()}`,
              )
              .join("\n")
          : (result.note ?? "没有搜到相关记忆。可尝试 scope=all 或换关键词。");
        return ok(text, { ...result, items });
      } catch (e) {
        deps.log("warn", "control-mcp: memory_search failed:", String(e));
        return fail("MEMORY_SEARCH_FAILED", `检索记忆失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_memory_list",
    {
      title: "List WeMind long-term memories",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      description:
        'List memories for "你还记得什么/查看记忆" requests. Defaults to active + candidate, limit 50 (max 200). For a short WeChat reply show at most 20 / ~1500 chars and suggest export for the rest.',
      inputSchema: z
        .object({
          scope: MEMORY_SCOPE,
          kind: MEMORY_KIND,
          status: MEMORY_STATUS,
          limit: z.number().int().min(1).max(200).optional(),
          cwd: MEMORY_CWD,
        })
        .strict(),
    },
    async ({ scope, kind, status, limit, cwd }) => {
      try {
        if (!dbExists()) return ok("还没有记忆。", { count: 0, items: [] });
        const items = withService((svc) =>
          svc.list({
            scope: scope ?? "all",
            kind,
            status: status ?? "active,candidate",
            limit: limit ?? 50,
            cwd: cwd ?? defaultCwd(),
            order: "updated",
          }),
        );
        const text = items.length
          ? items
              .map(
                (r) =>
                  `- [${r.id}] (${r.kind}/${r.scope}/${r.status}) ${r.text} · 更新 ${new Date(r.updated_at).toISOString()}`,
              )
              .join("\n")
          : "没有符合条件的记忆。";
        return ok(text, { count: items.length, items });
      } catch (e) {
        deps.log("warn", "control-mcp: memory_list failed:", String(e));
        return fail("MEMORY_LIST_FAILED", `读取记忆列表失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_memory_show",
    {
      title: "Show one WeMind memory with evidence",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      description: "Show full text, why, status, version and source quotes for one memory id.",
      inputSchema: z.object({ id: z.string().trim().min(1) }).strict(),
    },
    async ({ id }) => {
      try {
        if (!dbExists()) return fail("MEMORY_NOT_FOUND", `没有这条记忆：${id}`);
        const found = withService((svc) => svc.show(id));
        if (!found) return fail("MEMORY_NOT_FOUND", `没有这条记忆：${id}`);
        const r = found.record;
        const lines = [
          `记忆 ${r.id} · v${r.version}`,
          `${r.scope} · ${r.kind} · ${r.status} · ${r.origin}`,
          `为什么：${r.why}`,
          `创建 ${new Date(r.created_at).toISOString()} · 更新 ${new Date(r.updated_at).toISOString()}`,
          "",
          r.text,
        ];
        if (r.evidence.length) {
          lines.push("", "来源：");
          for (const ev of r.evidence.slice(0, 10)) {
            lines.push(
              `- ${clip(ev.quote, 300)}${ev.session_id ? `（会话 ${ev.session_id}${ev.turn_id ? ` · 回合 ${ev.turn_id}` : ""}）` : ""}`,
            );
          }
        }
        return ok(lines.join("\n"), found);
      } catch (e) {
        deps.log("warn", "control-mcp: memory_show failed:", String(e));
        return fail("MEMORY_SHOW_FAILED", `查看记忆失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_memory_save",
    {
      title: "Save or replace a WeMind long-term memory",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      description:
        "Save one durable memory. Requires text + kind + why + quote (user's original words or chat excerpt). Use confirmed=true ONLY when the user explicitly said to remember / confirmed saving; otherwise omit it and the memory becomes a candidate pending weekly review. If a similar memory should be replaced, pass replaces=<id> after listing/searching. Duplicate text returns the existing id. Never record user_id.",
      inputSchema: z
        .object({
          text: z.string().trim().min(4).describe("One self-contained memory sentence."),
          kind: z.enum([
            "preference",
            "rule",
            "fact",
            "profile",
            "reference",
            "procedure",
            "episode",
          ]),
          scope: MEMORY_SCOPE,
          why: z.string().trim().min(4).describe("Why this is worth remembering."),
          quote: z
            .string()
            .trim()
            .min(1)
            .describe("Verbatim user words or chat excerpt as evidence."),
          confirmed: z
            .boolean()
            .optional()
            .describe("True only if user explicitly asked/confirmed to remember."),
          replaces: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe("Old memory id to supersede atomically."),
          turn_id: z
            .number()
            .int()
            .positive()
            .optional()
            .describe(
              "Optional chat turn id; the server derives session_id and source time from it.",
            ),
          cwd: MEMORY_CWD,
        })
        .strict(),
    },
    async (input) => {
      try {
        if (!memoryWritable()) {
          return fail("MEMORY_DISABLED", "记忆系统当前已关闭，不能保存或修改记忆。");
        }
        const result = withService((svc) =>
          svc.save({
            text: input.text,
            kind: input.kind,
            ...(input.scope ? { scope: input.scope } : {}),
            cwd: input.cwd ?? defaultCwd(),
            why: input.why,
            quote: input.quote,
            ...(input.confirmed ? { confirmed: true } : {}),
            ...(input.replaces ? { replaces: input.replaces } : {}),
            ...(input.turn_id ? { turnId: input.turn_id } : {}),
            origin: "agent",
            actor: "mcp",
          }),
        );
        const lines = [
          result.duplicate
            ? `已存在相同记忆：${result.record.id}（未重复创建）`
            : result.replaced
              ? `已替代 ${result.replaced.id}，新记忆 ${result.record.id}（${result.record.status}）`
              : `已保存 ${result.record.id}（${result.record.status}${result.record.status === "candidate" ? "，待每周复盘确认" : ""}）`,
          `${result.record.scope} · ${result.record.kind} · ${result.record.text}`,
        ];
        if (result.similar.length) {
          lines.push(
            "相似记忆（若要替换请用 replaces）：",
            ...result.similar.map((s) => `- ${s.id} [${s.status}/${s.kind}] ${clip(s.text, 80)}`),
          );
        }
        return ok(lines.join("\n"), result);
      } catch (e) {
        deps.log("warn", "control-mcp: memory_save failed:", String(e));
        return fail("MEMORY_SAVE_FAILED", `保存记忆失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_memory_forget",
    {
      title: "Archive a WeMind long-term memory",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      description:
        "Soft-delete: mark memory archived (kept in version history and reversible via CLI rollback). Use when the user says to forget it. Physical purge is CLI-only (`wemind memory purge <id> --yes`) and the Agent must not run purge.",
      inputSchema: z
        .object({
          id: z.string().trim().min(1),
          reason: z.string().trim().min(1).optional(),
        })
        .strict(),
    },
    async ({ id, reason }) => {
      try {
        if (!memoryWritable()) {
          return fail("MEMORY_DISABLED", "记忆系统当前已关闭，不能归档或修改记忆。");
        }
        if (!dbExists()) return fail("MEMORY_NOT_FOUND", `没有这条记忆：${id}`);
        const r = withService((svc) => svc.forget(id, reason ?? "用户要求忘记", "mcp"));
        return ok(`已归档记忆 ${r.id}（状态 archived，可用 CLI memory rollback 恢复）。`, {
          id: r.id,
          status: r.status,
        });
      } catch (e) {
        deps.log("warn", "control-mcp: memory_forget failed:", String(e));
        return fail("MEMORY_FORGET_FAILED", `归档记忆失败：${String(e)}`);
      }
    },
  );

  server.registerTool(
    "wemind_memory_export",
    {
      title: "Export WeMind memories to a file",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      description:
        'Write a read-only export into the account memory/export directory (no arbitrary path allowed). Returns path, bytes and count; then send it to the user with wemind_attach_file(source=path, kind="file"). Default markdown includes active + candidate, no full history; use include_history only for backups. Avoid sending more than one export file per user request.',
      inputSchema: z
        .object({
          format: z.enum(["md", "json", "jsonl"]).optional().describe("Default md."),
          scope: MEMORY_SCOPE,
          status: MEMORY_STATUS,
          kind: MEMORY_KIND,
          include_history: z.boolean().optional(),
          limit: z.number().int().min(1).max(2000).optional(),
          inline: z
            .boolean()
            .optional()
            .describe("When <= 64KB, also return exported text in structured data."),
          cwd: MEMORY_CWD,
        })
        .strict(),
    },
    async ({ format, scope, status, kind, include_history, limit, inline, cwd }) => {
      try {
        if (!dbExists()) return fail("MEMORY_EMPTY", "还没有记忆可以导出。");
        const fmt = format ?? "md";
        const result = withService((svc) =>
          svc.export({
            format: fmt,
            scope: scope ?? "all",
            cwd: cwd ?? defaultCwd(),
            ...(status ? { status } : {}),
            ...(kind ? { kind } : {}),
            ...(include_history ? { history: true } : {}),
            ...(limit ? { limit } : {}),
          }),
        );
        const inlineOk = Boolean(inline) && result.bytes <= 64 * 1024;
        const text = `已导出 ${result.count} 条记忆 → ${result.path}（${result.bytes} 字节，${fmt}）。用 wemind_attach_file(source="${result.path}", kind="file") 发送给用户。`;
        return ok(text, {
          path: result.path,
          bytes: result.bytes,
          count: result.count,
          format: fmt,
          ...(include_history ? { includeHistory: true } : {}),
          ...(inlineOk ? { text: result.text } : {}),
        });
      } catch (e) {
        deps.log("warn", "control-mcp: memory_export failed:", String(e));
        return fail("MEMORY_EXPORT_FAILED", `导出记忆失败：${String(e)}`);
      }
    },
  );
}
