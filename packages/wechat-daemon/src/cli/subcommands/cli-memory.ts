/**
 * `wemind memory`：状态、检索、列表、查看、历史版本、导出、保存、忘记、回滚、清理。
 *
 * 账号目录选择与 `wemind chat` 一致：--key > WECHAT_DATA_DIR > 默认账号。
 * 只读子命令不会创建记忆库；写命令才打开可写库。
 */

import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import { pickKey } from "../cli-context.js";
import { memoryServiceFor, type MemoryService } from "../../memory/service.js";
import type { MemoryRecord, MemoryVersionRecord } from "../../memory/types.js";

const USAGE = `用法：
  memory [status]                              当前账号的记忆库状态、数量、下次整理时间
  memory list [--scope auto|all|global|project|x] [--kind 类型] [--status active,candidate,...] [--limit N] [--all]
  memory search <关键词> [--scope auto|all|global|project|x] [--kind 类型] [--status ...] [--limit N]
  memory show <id> [--history]                  看一条记忆的正文、来源、适用用户（--history 含版本历史）
  memory history <id> [--json]                  看一条记忆的全部版本（含操作者、原因、任务号）
  memory export [--format md|jsonl|json] [--scope ...] [--status ...] [--kind ...] [--history] [--out 路径|-] [--limit N]
  memory save --text <正文> --kind <类型> --why <原因> --quote <原话> [--scope ...] [--confirmed] [--replaces <id>]
  memory forget <id> [--reason 原因]            归档一条记忆（不物理删除）
  memory rollback <id> --to <版本号>            回滚单条记忆（新增一条回滚版本，不抹掉历史）
  memory rollback --job <任务号> [--dry-run]    回滚某次整理任务改过的全部记忆
  memory purge <id> --yes                       物理删除一条记忆及其版本/证据（不可恢复）
  --key <key|label>                             指定账号；不写用当前/默认账号
  --cwd <路径>                                  指定当前项目目录（默认用当前工作目录）
  --json                                        list/search/show/history/status 输出 JSON

说明：每个账号独立一个 SQLite 文件，默认在 <账号目录>/memory/memory.db；导出默认写到 <账号目录>/memory/export/。`;

function resolveAccountDir(sel?: string): string {
  if (sel) return accountDir(pickKey(sel));
  const env = process.env.WECHAT_DATA_DIR?.trim();
  return env || accountDir(pickKey());
}

function takeFlag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} 缺少参数值`);
  args.splice(i, 2);
  return v;
}

function takeBool(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function noExtra(args: string[], usage: string): void {
  if (args.length) throw new Error(`不认识的参数：${args.join(" ")}\n用法：${usage}`);
}

function parseIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 必须是正整数`);
  return n;
}

function short(text: string, max = 100): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function whereText(r: MemoryRecord): string {
  return `${r.scope} · ${r.kind} · ${r.status} · ${r.origin} · v${r.version}`;
}

function recordLine(r: MemoryRecord): string {
  return `  ${r.id}  [${r.status}] ${r.text}\n    ${whereText(r)} · 更新 ${new Date(r.updated_at).toISOString()}`;
}

function snapshotText(json: string | null | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : undefined;
  } catch {
    return undefined;
  }
}

function versionLine(v: MemoryVersionRecord): string {
  const at = new Date(v.created_at).toISOString();
  const before = short(snapshotText(v.before_json) ?? "（无）", 50);
  const after = short(snapshotText(v.after_json) ?? "（无）", 50);
  return `  v${v.version}  ${v.op}  ${at}  ${v.actor}${v.job_id ? ` · 任务 ${v.job_id}` : ""}${v.reason ? ` · ${short(v.reason, 50)}` : ""}\n      ${before} → ${after}`;
}

function jsonOut(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function cmdMemory(args: string[]): string {
  const sel = takeFlag(args, "--key");
  const cwdFlag = takeFlag(args, "--cwd");
  const json = takeBool(args, "--json");
  const sub = args.shift() ?? "status";
  if (sub === "help" || sub === "--help" || sub === "-h") return USAGE;
  const dir = resolveAccountDir(sel);
  const svc = memoryServiceFor(dir, sel ?? path.basename(dir));
  const cwd = cwdFlag ?? process.cwd();
  try {
    switch (sub) {
      case "status":
        return memoryStatus(svc, json);
      case "list":
        return memoryList(svc, args, cwd, json);
      case "search":
        return memorySearch(svc, args, cwd, json);
      case "show":
        return memoryShow(svc, args, json);
      case "history":
        return memoryHistory(svc, args, json);
      case "export":
        return memoryExport(svc, args, cwd);
      case "save":
        return memorySave(svc, args, cwd);
      case "forget":
        return memoryForget(svc, args);
      case "rollback":
        return memoryRollback(svc, args);
      case "purge":
        return memoryPurge(svc, args);
      default:
        throw new Error(`未知的 memory 子命令「${sub}」。\n\n${USAGE}`);
    }
  } finally {
    svc.close();
  }
}

function memoryStatus(svc: MemoryService, json: boolean): string {
  const st = svc.status();
  if (json) return jsonOut(st);
  const m = st.settings;
  const lines = [
    `记忆库：${st.exists ? st.dbPath : "还没有创建（首次保存或首次整理时创建）"}`,
    `账号：${st.account}`,
    `记忆：${st.counts.total} 条` +
      (st.counts.byStatus && Object.keys(st.counts.byStatus).length
        ? `（${Object.entries(st.counts.byStatus)
            .map(([k, v]) => `${k} ${v}`)
            .join(" · ")}）`
        : ""),
    `已整理回合：${st.processedTurns}`,
    `自动整理：${m.enabled ? "开" : "关"} · 每日 ${m.dailyEnabled ? m.dailyTime : "关"} · 每周 ${m.weeklyEnabled ? `周${m.weeklyDay === 0 ? "日" : m.weeklyDay} ${m.weeklyTime}` : "关"}`,
    ...(st.nextDaily ? [`下次每日整理：${st.nextDaily}`] : []),
    ...(st.nextWeekly ? [`下次每周复盘：${st.nextWeekly}`] : []),
  ];
  if (st.lastJobs?.length) {
    lines.push("最近任务：");
    for (const j of st.lastJobs.slice(0, 5)) {
      lines.push(
        `  ${j.id}  ${j.type}  ${j.status}  ${new Date(j.started_at).toISOString()}${j.finished_at ? ` → ${new Date(j.finished_at).toISOString()}` : ""}${j.turn_count ? ` · ${j.turn_count} 回合` : ""}${j.error ? ` · ${short(j.error, 80)}` : ""}`,
      );
    }
  }
  lines.push(
    "",
    "看内容：memory list / memory search <关键词>；导出：memory export；版本历史：memory history <id>。",
  );
  return lines.join("\n");
}

function parseCommonFilters(args: string[]): {
  scope?: string;
  kind?: string;
  status?: string;
  limit?: number;
} {
  const scope = takeFlag(args, "--scope");
  const kind = takeFlag(args, "--kind");
  const status = takeFlag(args, "--status");
  const limit = parseIntFlag(takeFlag(args, "--limit"), "--limit");
  return {
    ...(scope ? { scope } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
    ...(limit ? { limit } : {}),
  };
}

function memoryList(svc: MemoryService, args: string[], cwd: string, json: boolean): string {
  const filters = parseCommonFilters(args);
  const includeArchived = takeBool(args, "--all");
  noExtra(args, "memory list [--scope ...] [--kind ...] [--status ...] [--limit N] [--all]");
  const status = includeArchived ? "all" : (filters.status ?? "active,candidate");
  const items = svc.list({
    ...(filters.scope ? { scope: filters.scope } : {}),
    kind: filters.kind,
    status,
    ...(filters.limit ? { limit: filters.limit } : { limit: 50 }),
    cwd,
    order: "updated",
  });
  if (json) return jsonOut({ count: items.length, items });
  if (!items.length) return "还没有符合条件的记忆。";
  return [`共 ${items.length} 条（最近更新的在前）：`, ...items.map(recordLine)].join("\n");
}

function memorySearch(svc: MemoryService, args: string[], cwd: string, json: boolean): string {
  const filters = parseCommonFilters(args);
  const q = args.join(" ").trim();
  if (!q) throw new Error("用法：memory search <关键词> [--scope auto|all|global|project|x]");
  const result = svc.search({
    query: q,
    ...(filters.scope ? { scope: filters.scope } : {}),
    kind: filters.kind,
    status: filters.status ?? "active",
    limit: filters.limit ?? 10,
    cwd,
  });
  if (json) return jsonOut(result);
  if (!result.items.length) return result.note ?? `没有搜到「${q}」。`;
  const mode = result.mode === "fts" ? "全文匹配" : "列表";
  return [
    `搜到 ${result.items.length} 条（${mode} · scope=${result.scope}）：`,
    ...result.items.map(recordLine),
  ].join("\n");
}

function memoryShow(svc: MemoryService, args: string[], json: boolean): string {
  const id = args.shift();
  if (!id) throw new Error("用法：memory show <id> [--history]");
  const history = takeBool(args, "--history");
  noExtra(args, "memory show <id> [--history]");
  const found = svc.show(id, history);
  if (!found) throw new Error(`没有这条记忆：${id}`);
  if (json) return jsonOut(found);
  const r = found.record;
  const lines = [
    `记忆 ${r.id}`,
    `位置：${whereText(r)}`,
    `来源：${r.origin}`,
    `创建：${new Date(r.created_at).toISOString()} · 更新：${new Date(r.updated_at).toISOString()}`,
    `为什么：${r.why}`,
    "",
    "【正文】",
    r.text,
  ];
  if (r.evidence?.length) {
    lines.push("", "【来源原话/证据】");
    for (const e of r.evidence) {
      lines.push(
        `- ${e.quote}${e.session_id ? `（会话 ${e.session_id}${e.turn_id ? ` · 回合 ${e.turn_id}` : ""}）` : ""}`,
      );
    }
  }
  if (found.versions?.length) {
    lines.push("", `【版本历史】共 ${found.versions.length} 个版本（新的在前）：`);
    for (const v of [...found.versions].reverse()) lines.push(versionLine(v));
  }
  return lines.join("\n");
}

function memoryHistory(svc: MemoryService, args: string[], json: boolean): string {
  const id = args.shift();
  if (!id) throw new Error("用法：memory history <id>");
  noExtra(args, "memory history <id> [--json]");
  const found = svc.history(id);
  if (!found) throw new Error(`没有这条记忆：${id}`);
  if (json) return jsonOut(found);
  return [
    `记忆 ${id} 当前 v${found.record.version}：${short(found.record.text, 100)}`,
    `共 ${found.versions.length} 个版本（新的在前）：`,
    ...[...found.versions].reverse().map(versionLine),
  ].join("\n");
}

function memoryExport(svc: MemoryService, args: string[], cwd: string): string {
  const rawFormat = takeFlag(args, "--format") ?? "md";
  if (rawFormat !== "md" && rawFormat !== "jsonl" && rawFormat !== "json") {
    throw new Error(`不支持的 --format：${rawFormat}（只能是 md、jsonl 或 json）`);
  }
  const format: "md" | "jsonl" | "json" = rawFormat;
  const out = takeFlag(args, "--out");
  const filters = parseCommonFilters(args);
  const history = takeBool(args, "--history");
  noExtra(
    args,
    "memory export [--format md|jsonl|json] [--scope ...] [--status ...] [--kind ...] [--history] [--out 路径|-] [--limit N]",
  );
  const result = svc.export({
    format,
    scope: filters.scope ?? "all",
    cwd,
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(history ? { history } : {}),
    ...(filters.limit ? { limit: filters.limit } : {}),
    ...(out ? { out } : {}),
  });
  if (out === "-") return result.text;
  return `已导出 ${result.count} 条记忆 → ${result.path}（${result.bytes} 字节）${history ? " · 含历史版本" : ""}`;
}

function memorySave(svc: MemoryService, args: string[], cwd: string): string {
  const text = takeFlag(args, "--text");
  const kind = takeFlag(args, "--kind") ?? "fact";
  const why = takeFlag(args, "--why");
  const quote = takeFlag(args, "--quote");
  const scope = takeFlag(args, "--scope");
  const replaces = takeFlag(args, "--replaces");
  const actor = takeFlag(args, "--actor") ?? "cli";
  const confirmed = takeBool(args, "--confirmed");
  noExtra(
    args,
    "memory save --text <正文> --kind <类型> --why <原因> --quote <原话> [--scope ...] [--confirmed] [--replaces <id>]",
  );
  if (!text || !why || !quote) {
    throw new Error("memory save 需要 --text、--why、--quote（缺一不可）。");
  }
  const r = svc.save({
    text,
    kind,
    why,
    quote,
    ...(scope ? { scope } : {}),
    cwd,
    confirmed,
    ...(replaces ? { replaces } : {}),
    actor,
  });
  const lines = [
    r.duplicate
      ? `已存在相同记忆：${r.record.id}（未重复创建）`
      : r.replaced
        ? `已替代 ${r.replaced.id}，新记忆 ${r.record.id}（${r.record.status}）`
        : `已保存 ${r.record.id}（${r.record.status}${r.record.status === "candidate" ? "，等每周复盘确认；用户明确确认过的用 --confirmed" : ""}）`,
    `  ${r.record.scope} · ${r.record.kind} · ${r.record.text}`,
  ];
  if (r.similar?.length) {
    lines.push("相似记忆（可直接用 memory show 查看；确认重复用 memory forget 归档旧项）：");
    for (const s of r.similar) lines.push(`  ${s.id}  [${s.status}] ${short(s.text, 80)}`);
  }
  return lines.join("\n");
}

function memoryForget(svc: MemoryService, args: string[]): string {
  const id = args.shift();
  if (!id) throw new Error("用法：memory forget <id> [--reason 原因]");
  const reason = takeFlag(args, "--reason") ?? "用户要求忘记";
  noExtra(args, "memory forget <id> [--reason 原因]");
  const r = svc.forget(id, reason, "cli");
  return `已归档记忆 ${r.id}（状态 archived，可用 memory history ${r.id} 查看，或用 memory rollback 恢复）。`;
}

function memoryRollback(svc: MemoryService, args: string[]): string {
  const jobId = takeFlag(args, "--job");
  if (jobId) {
    const dryRun = takeBool(args, "--dry-run");
    const yes = takeBool(args, "--yes");
    noExtra(args, "memory rollback --job <任务号> [--dry-run] --yes");
    if (!yes && !dryRun)
      throw new Error("整批回滚会改动多条记忆，确认请在后面加 --yes（可先用 --dry-run 预演）。");
    const r = svc.rollbackJob(jobId, "cli", dryRun) as {
      changes?: unknown[];
      skipped?: unknown[];
      dryRun?: boolean;
    };
    const n = Array.isArray(r.changes) ? r.changes.length : 0;
    const skipped = Array.isArray(r.skipped) ? r.skipped.length : 0;
    return `${dryRun ? "[预演] " : ""}回滚任务 ${jobId}：${n} 条记忆会/已回滚${skipped ? `，${skipped} 条跳过（后续被改动或已删除）` : ""}。`;
  }
  const id = args.shift();
  const toRaw = takeFlag(args, "--to");
  const reason = takeFlag(args, "--reason");
  noExtra(args, "memory rollback <id> --to <版本号> [--reason 原因]");
  if (!id || !toRaw) throw new Error("用法：memory rollback <id> --to <版本号>");
  const to = Number(toRaw);
  if (!Number.isInteger(to) || to < 1) throw new Error("--to 必须是正整数版本号");
  const r = svc.rollbackMemory(id, to, "cli", reason);
  return `已把记忆 ${id} 回滚到 v${to} 的内容（产生新版本 v${r.version}${reason ? `；原因：${reason}` : ""}）。`;
}

function memoryPurge(svc: MemoryService, args: string[]): string {
  const id = args.shift();
  const yes = takeBool(args, "--yes");
  noExtra(args, "memory purge <id> --yes");
  if (!id) throw new Error("用法：memory purge <id> --yes");
  if (!yes) throw new Error("purge 会物理删除记忆及其版本/证据，确认请在后面加 --yes。");
  const ok = svc.purge(id);
  if (!ok) throw new Error(`没有这条记忆：${id}`);
  return `已物理删除记忆 ${id} 及其版本、证据（不可恢复）。`;
}
