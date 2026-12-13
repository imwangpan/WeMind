import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "@wemind/wechat-ilink-core";

import { describeRetention, normalizeRetention } from "../../history/retention.js";
import { exportHistory, localTime } from "../../history/export.js";
import {
  chatStats,
  getTurn,
  listSessions,
  listTurns,
  openHistoryForRead,
  resolveSessionId,
} from "../../history/query.js";
import { searchTurns } from "../../history/search.js";
import { HistoryStore, historyDbPath } from "../../history/store.js";
import { readWechatSettings } from "../../agents/config/wechat-settings.js";

/**
 * `wemind chat`：在没有 UI 的情况下翻聊天记录、搜关键词、导出一份文件、清理旧记录。
 *
 * 为什么 CLI 读库也只读不建：用户可能只是「看看有没有记」，不该因此凭空多出一个 chat.db；
 * 写操作（清理）显式要求 `--yes`，其余子命令一律不改库。
 */

const USAGE = `用法：
  chat list [--limit N] [--agent 名字]       最近的会话（带短编号，可直接给 chat show 用）
  chat show <会话> [--limit N]               某场会话的回合列表（会话可写短编号或完整 id）
  chat turn <回合 id>                        单个回合的完整过程（输入、思考、工具、输出）
  chat search <关键词> [--days N] [--fuzzy]  在记录里搜（默认短语匹配，不够再模糊）
  chat stats                                 记录库多大、记了多久、按 agent 分布
  chat export [--format md|jsonl|csv] [--out 路径|目录] [--session 会话] [--days N] [--incremental]
                                             导出成文件（不给 --out 就存到数据目录的 exports 下）
  chat clear --days N --yes                  删除最近 N 天之前的记录（N=0 就是全删，不可撤销）

保留策略（记多久、多大）用 config history 改，别在这里另开一套写法。

说明：chat 与 config history 读写同一个库 <数据目录>/chat-history/chat.db；保留策略由 daemon 后台执行。`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} 缺少参数值`);
  args.splice(i, 2);
  return v;
}

/** 同 flag()，但允许 0（0 在这里是「全删」的合法值，num() 会当成非法）。 */
function flagAllowValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function hasFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${value} 不是正整数`);
  return n;
}

function bytesText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function short(text: string, max = 60): string {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function requireStore(): HistoryStore {
  const store = openHistoryForRead(DATA_DIR);
  if (!store) throw new Error(`还没有聊天记录（库文件 ${historyDbPath(DATA_DIR)} 不存在）。`);
  return store;
}

function sessionLabel(shortId: number | undefined, label: string | undefined): string {
  const sid = shortId === undefined ? "?" : String(shortId);
  return label ? `${sid} · ${label}` : `会话 ${sid}`;
}

export function cmdChat(args: string[]): string {
  const sub = args.shift();
  switch (sub) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return USAGE;
    case "list":
      return chatList(args);
    case "show":
      return chatShow(args);
    case "turn":
      return chatTurn(args);
    case "search":
      return chatSearch(args);
    case "stats":
      return chatStatsText();
    case "export":
      return chatExport(args);
    case "clear":
      return chatClear(args);
    default:
      throw new Error(`未知的 chat 子命令「${sub}」。\n\n${USAGE}`);
  }
}

function chatList(args: string[]): string {
  const limit = num(flag(args, "--limit")) ?? 20;
  const agent = flag(args, "--agent");
  const store = requireStore();
  try {
    const { items } = listSessions(store, { agent, limit });
    if (!items.length) return "还没有聊天记录。";
    const total = chatStats(store).sessions;
    const lines = items.map((s) => {
      const label = s.label ?? s.title ?? "（未命名）";
      return `#${s.shortId}  ${label}  ·  ${s.agent}  ·  ${s.turns} 轮  ·  最近 ${localTime(s.lastUsedAt)}\n     ${s.sessionId}`;
    });
    return [`共 ${total} 场会话，显示 ${items.length} 场（最近的在前）：`, ...lines].join("\n");
  } finally {
    store.close();
  }
}

function chatShow(args: string[]): string {
  const ref = args.shift();
  if (!ref) throw new Error("用法：chat show <会话短编号|完整 id> [--limit N]");
  const limit = num(flag(args, "--limit")) ?? 20;
  const store = requireStore();
  try {
    const numeric = Number(ref);
    const sessionId = resolveSessionId(store, {
      sessionId: Number.isInteger(numeric) ? undefined : ref,
      shortId: Number.isInteger(numeric) ? numeric : undefined,
    });
    if (!sessionId) throw new Error(`没有编号为 ${ref} 的会话。`);
    const { items } = listTurns(store, { sessionId, limit });
    if (!items.length) return `会话 ${ref} 里没有回合。`;
    const lines = items.map((t) => {
      const head = `#${t.id}  ${localTime(t.startedAt)}  ·  ${t.agent}  ·  ${t.status}${t.error ? `（${short(t.error, 40)}）` : ""}`;
      const io = `     我：${short(t.inputText)}\n     回：${short(t.sentText ?? "（无输出）")}`;
      return `${head}\n${io}`;
    });
    return [
      `会话 ${ref} 最近 ${items.length} 轮（新的在前）：`,
      ...lines,
      "",
      "看某一轮的完整过程：chat turn <回合 id>",
    ].join("\n");
  } finally {
    store.close();
  }
}

function chatTurn(args: string[]): string {
  const id = num(args.shift());
  if (!id) throw new Error("用法：chat turn <回合 id>");
  const store = requireStore();
  try {
    const turn = getTurn(store, id);
    if (!turn) throw new Error(`没有 ${id} 号回合（可能已被保留策略清理）。`);
    const lines: string[] = [
      `回合 #${turn.id} · ${sessionLabel(turn.shortId, turn.sessionLabel)} · ${localTime(turn.startedAt)}`,
      `状态：${turn.status}${turn.error ? `（${turn.error}）` : ""} · Agent：${turn.agent}${turn.model ? ` · 模型：${turn.model}` : ""}`,
      turn.durationMs === undefined ? "" : `耗时：${(turn.durationMs / 1000).toFixed(1)} 秒`,
      "",
      "【输入】",
      turn.inputText || "（空）",
    ];
    if (turn.injected) lines.push("", "【注入上下文】", turn.injected);
    lines.push("", "【过程】");
    const base = turn.startedAt;
    for (const e of turn.events) {
      const at = `+${Math.max(0, Math.round((e.at - base) / 1000))}s`;
      const body = [e.text, e.detail].filter(Boolean).join(" — ");
      const tag = e.type === "tool" ? `tool${e.toolId ? ` ${e.toolId}` : ""}` : e.type;
      lines.push(`  [${at}] ${tag}: ${body || "（空）"}`);
    }
    if (turn.truncated) lines.push("  （事件太多，只显示前一部分）");
    lines.push("", "【输出】", turn.sentText ?? "（没有发出任何回复）");
    if (turn.usage) lines.push("", `用量：${turn.usage.used}/${turn.usage.size}`);
    return lines.join("\n");
  } finally {
    store.close();
  }
}

function chatSearch(args: string[]): string {
  const fuzzy = hasFlag(args, "--fuzzy");
  const days = num(flag(args, "--days"));
  const limit = num(flag(args, "--limit")) ?? 10;
  const q = args.join(" ").trim();
  if (!q) throw new Error("用法：chat search <关键词> [--days N] [--fuzzy]");
  const store = requireStore();
  try {
    const result = searchTurns(store, { query: q, days, fuzzy, limit });
    if (!result.hits.length) return result.note ?? `没有搜到「${q}」。`;
    const lines = result.hits.map(
      (h) =>
        `#${h.turnId}  ${localTime(h.startedAt)}  ${sessionLabel(h.shortId, h.label)}  ·  ${h.agent}\n     ${short(h.snippet, 100)}`,
    );
    const mode =
      result.mode === "phrase" ? "短语匹配" : result.mode === "near" ? "模糊匹配" : "逐条比对";
    return [
      `搜到 ${result.hits.length} 条（${mode}）：`,
      ...lines,
      "",
      "看整轮：chat turn <回合 id>",
    ].join("\n");
  } finally {
    store.close();
  }
}

function chatStatsText(): string {
  const store = requireStore();
  try {
    const s = chatStats(store);
    const settings = normalizeRetention(readWechatSettings(DATA_DIR).settings.history);
    const lines = [
      `记录库：${store.path}`,
      `体积：${bytesText(s.dbBytes)}  ·  会话 ${s.sessions}  ·  回合 ${s.turns}  ·  事件 ${s.events}`,
      `时间范围：${s.oldestAt ? localTime(s.oldestAt) : "—"} ～ ${s.newestAt ? localTime(s.newestAt) : "—"}`,
      `保留策略：${describeRetention(settings)}`,
    ];
    if (s.byAgent.length)
      lines.push(`按 Agent：${s.byAgent.map((a) => `${a.agent} ${a.turns}`).join(" · ")}`);
    if (s.byStatus.length)
      lines.push(`按状态：${s.byStatus.map((a) => `${a.status} ${a.turns}`).join(" · ")}`);
    return lines.join("\n");
  } finally {
    store.close();
  }
}

function chatExport(args: string[]): string {
  const format = (flag(args, "--format") ?? "md") as "md" | "jsonl" | "csv";
  if (!["md", "jsonl", "csv"].includes(format)) throw new Error("--format 只能是 md、jsonl 或 csv");
  const incremental = hasFlag(args, "--incremental");
  const days = num(flag(args, "--days"));
  const sessionRef = flag(args, "--session");
  const out = flag(args, "--out") ?? path.join(DATA_DIR, "exports");
  const store = requireStore();
  try {
    const numeric = Number(sessionRef);
    const sessionId = sessionRef
      ? resolveSessionId(store, {
          sessionId: Number.isInteger(numeric) ? undefined : sessionRef,
          shortId: Number.isInteger(numeric) ? numeric : undefined,
        })
      : undefined;
    if (sessionRef && !sessionId) throw new Error(`没有编号为 ${sessionRef} 的会话。`);
    const result = exportHistory(store, {
      format,
      out,
      sessionId,
      from: days ? Date.now() - days * 86_400_000 : undefined,
      incremental,
    });
    if (!result.turns && !result.appended)
      return `没有可导出的记录（写了空文件：${result.path}）。`;
    return `已导出 ${result.turns} 轮 → ${result.path}（${bytesText(fs.statSync(result.path).size)}）`;
  } finally {
    store.close();
  }
}

function chatClear(args: string[]): string {
  const rawDays = flagAllowValue(args, "--days");
  const yes = hasFlag(args, "--yes");
  const days = rawDays === undefined ? undefined : Number(rawDays);
  if (days === undefined || !Number.isInteger(days) || days < 0)
    throw new Error("用法：chat clear --days N --yes（N=0 表示全删）");
  if (!yes) throw new Error("这会永久删除聊天记录，确认请在后面加 --yes。");
  const store = requireStore();
  try {
    // N=0 → 今天之前全部删掉；N>0 → 只删 N 天之前的。
    const cutoff = Date.now() - days * 86_400_000;
    const { turns } = store.deleteTurnsBefore(cutoff);
    store.vacuum();
    return turns === 0
      ? "没有需要删除的记录。"
      : days === 0
        ? `已删除全部 ${turns} 轮聊天记录。`
        : `已删除 ${turns} 轮（保留最近 ${days} 天）。`;
  } finally {
    store.close();
  }
}
