import fs from "node:fs";
import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import { pickKey } from "../cli-context.js";
import {
  describeRetention,
  normalizeRetention,
  RETENTION_DAY_OPTIONS,
  type RetentionOptions,
} from "../../history/retention.js";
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
import {
  readWechatSettings,
  saveWechatSettings,
  wechatSettingsPath,
} from "../../agents/config/wechat-settings.js";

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
  chat config [days 3|7|14|30|0] [max-mb N|0] [on|off]
                                             记多久 / 库体积上限 / 是否记录（不给参数就显示当前档位）
  --key <key|label>                          查指定账号；不写就是默认账号（目录跟着账号走）

说明：下面这些子命令读写同一个库 <数据目录>/chat-history/chat.db；清理由 daemon 每轮结束和启动时按保留策略自动执行。`;

/**
 * chat 命令看哪个目录：目录始终跟着账号走（`accounts.json` 里登记的目录）。
 *  1. 给了 `--key`（key 或 label）就查指定账号；
 *  2. 否则看 `WECHAT_DATA_DIR`——daemon / worker / agent 会话里注入的就是所属账号目录；
 *  3. 都没有就按默认账号（`accounts.json` 的 default）。
 * 不能直接用 core 的 `DATA_DIR`：它没环境变量时固定落 `~/.wemind/default`，多账号机器上是空目录。
 */
function chatDataDir(sel?: string): string {
  if (sel) return accountDir(pickKey(sel));
  const env = process.env.WECHAT_DATA_DIR?.trim();
  return env || accountDir(pickKey());
}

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
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} 缺少参数值`);
  args.splice(i, 2);
  return v;
}

/** 解析完已知参数后，还有剩的都没取——报错而不是静默吞掉（拼错 --days 会悄悄按默认值跑）。 */
function noExtra(args: string[], usage: string): void {
  if (args.length > 0) throw new Error(`不认识的参数：${args.join(" ")}\n用法：${usage}`);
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

function requireStore(dir: string): HistoryStore {
  const store = openHistoryForRead(dir);
  if (!store) throw new Error(`还没有聊天记录（库文件 ${historyDbPath(dir)} 不存在）。`);
  // 库版本过新（旧版 CLI 看新版库）时只能只读浏览，交给上层报清楚，不能装成空库。
  if (store.problem) {
    const problem = store.problem;
    store.close();
    throw new Error(problem);
  }
  return store;
}

function sessionLabel(shortId: number | undefined, label: string | undefined): string {
  const sid = shortId === undefined ? "?" : String(shortId);
  return label ? `${sid} · ${label}` : `会话 ${sid}`;
}

export function cmdChat(args: string[]): string {
  const sel = flag(args, "--key");
  const sub = args.shift();
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") return USAGE;
  const dir = chatDataDir(sel);
  switch (sub) {
    case "list":
      return chatList(args, dir);
    case "show":
      return chatShow(args, dir);
    case "turn":
      return chatTurn(args, dir);
    case "search":
      return chatSearch(args, dir);
    case "stats":
      noExtra(args, "chat stats");
      return chatStatsText(dir);
    case "export":
      return chatExport(args, dir);
    case "clear":
      return chatClear(args, dir);
    case "config":
      return chatConfig(args, dir);
    default:
      throw new Error(`未知的 chat 子命令「${sub}」。\n\n${USAGE}`);
  }
}

function chatList(args: string[], dir: string): string {
  const limit = num(flag(args, "--limit")) ?? 20;
  const agent = flag(args, "--agent");
  noExtra(args, "chat list [--limit N] [--agent 名称]");
  const store = requireStore(dir);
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

function chatShow(args: string[], dir: string): string {
  const ref = args.shift();
  if (!ref) throw new Error("用法：chat show <会话短编号|完整 id> [--limit N]");
  const limit = num(flag(args, "--limit")) ?? 20;
  noExtra(args, "chat show <会话短编号|完整 id> [--limit N]");
  const store = requireStore(dir);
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

function chatTurn(args: string[], dir: string): string {
  const id = num(args.shift());
  if (!id) throw new Error("用法：chat turn <回合 id>");
  noExtra(args, "chat turn <回合 id>");
  const store = requireStore(dir);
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

function chatSearch(args: string[], dir: string): string {
  const fuzzy = hasFlag(args, "--fuzzy");
  const days = num(flag(args, "--days"));
  const limit = num(flag(args, "--limit")) ?? 10;
  const q = args.join(" ").trim();
  if (args.some((a) => a.startsWith("--")))
    throw new Error(`不认识的参数：${args.filter((a) => a.startsWith("--")).join(" ")}`);
  if (!q) throw new Error("用法：chat search <关键词> [--days N] [--fuzzy]");
  const store = requireStore(dir);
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

function chatStatsText(dir: string): string {
  const store = requireStore(dir);
  try {
    const s = chatStats(store);
    const settings = normalizeRetention(readWechatSettings(dir).settings.history);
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

function chatExport(args: string[], dir: string): string {
  const format = (flag(args, "--format") ?? "md") as "md" | "jsonl" | "csv";
  if (!["md", "jsonl", "csv"].includes(format)) throw new Error("--format 只能是 md、jsonl 或 csv");
  const incremental = hasFlag(args, "--incremental");
  const days = num(flag(args, "--days"));
  const sessionRef = flag(args, "--session");
  const out = flag(args, "--out") ?? path.join(dir, "exports");
  noExtra(
    args,
    "chat export [--format md|jsonl|csv] [--days N] [--session 会话] [--out 路径] [--incremental]",
  );
  const store = requireStore(dir);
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

function chatClear(args: string[], dir: string): string {
  const rawDays = flagAllowValue(args, "--days");
  const yes = hasFlag(args, "--yes");
  const days = rawDays === undefined ? undefined : Number(rawDays);
  noExtra(args, "chat clear --days N --yes（N=0 表示全删）");
  if (days === undefined || !Number.isInteger(days) || days < 0)
    throw new Error("用法：chat clear --days N --yes（N=0 表示全删）");
  if (!yes) throw new Error("这会永久删除聊天记录，确认请在后面加 --yes。");
  // 清理是写操作：只读连接改不了库，这里直接开可写库；库不存在就当没记录。
  if (!fs.existsSync(historyDbPath(dir)))
    throw new Error(`还没有聊天记录（库文件 ${historyDbPath(dir)} 不存在）。`);
  const store = new HistoryStore(historyDbPath(dir));
  if (store.problem) {
    const problem = store.problem;
    store.close();
    throw new Error(problem);
  }
  try {
    // N=0 → 今天之前全部删掉；N>0 → 只删 N 天之前的。
    const cutoff = Date.now() - days * 86_400_000;
    const { turns } = store.deleteTurnsBefore(cutoff);
    // 进行中的回合不删（删了收尾时撞外键）；告诉用户它还在，不是漏清。
    const running = Number(
      store.query<{ n: number }>(
        "SELECT COUNT(*) AS n FROM chat_turns WHERE started_at < ? AND status = 'running'",
        cutoff,
      )[0]?.n ?? 0,
    );
    store.vacuum();
    const skipped = running > 0 ? `（${running} 轮进行中的保留，结束之后再清一次）` : "";
    return turns === 0
      ? `没有需要删除的记录。${skipped}`
      : days === 0
        ? `已删除全部 ${turns} 轮聊天记录。${skipped}`
        : `已删除 ${turns} 轮（保留最近 ${days} 天）。${skipped}`;
  } finally {
    store.close();
  }
}

/**
 * `chat config`：聊天记录的保留设置（`days 3|7|14|30|0`、`max-mb N|0`、`on|off`）。
 * 写的是 daemon 每轮读的同一份 `wechat-settings.json`，不另设一套开关；`chat stats` 只读展示。
 */
function chatConfig(args: string[], dir: string): string {
  const cur = readWechatSettings(dir);
  // 读不懂就别写：保存时用「读到的部分」整份覆盖会把用户其它设置抹掉。
  if (cur.problem)
    throw new Error(
      `${cur.problem}\n先修好 ${wechatSettingsPath(dir)} 再改聊天记录设置（这里不会替你覆盖）。`,
    );
  const next: RetentionOptions = { ...cur.settings.history };
  if (args.length === 0) {
    return [
      `聊天记录：${describeRetention(next)}`,
      `可选：days ${RETENTION_DAY_OPTIONS.join("/")}（0＝永久）；max-mb 任意整数 或 0（不限制）；on / off`,
      `写 ${wechatSettingsPath(dir)}；下一次清理时生效（每轮结束扫、daemon 启动扫），不需重启。`,
      `例：wemind chat config days 14 max-mb 500`,
    ].join("\n");
  }
  const changes: string[] = [];
  while (args.length) {
    const what = (args.shift() ?? "").toLowerCase();
    if (what === "on" || what === "off") {
      next.enabled = what === "on";
      changes.push(`enable=${next.enabled}`);
      continue;
    }
    const raw = args.shift();
    if (raw === undefined) throw new Error(`${what} 缺少参数值`);
    if (what === "days") {
      const days = Number(raw);
      if (!RETENTION_DAY_OPTIONS.includes(days as never))
        throw new Error(`days 只能是 ${RETENTION_DAY_OPTIONS.join("/")}（0＝永久）`);
      next.days = days;
      changes.push(`days=${days}`);
      continue;
    }
    if (what === "max-mb" || what === "maxmb") {
      const mb = Number(raw);
      if (!Number.isFinite(mb) || mb < 0 || !Number.isInteger(mb))
        throw new Error("max-mb 需要非负整数（单位 MB；0＝不限制）");
      next.maxBytes = mb === 0 ? 0 : mb * 1024 * 1024;
      changes.push(`max-mb=${mb}`);
      continue;
    }
    throw new Error(`不认识的设置项「${what}」：只支持 days / max-mb / on / off`);
  }
  const merged = normalizeRetention(next);
  saveWechatSettings({ ...cur.settings, history: merged }, dir);
  return [
    `聊天记录已更新：${changes.join("，")}`,
    `当前：${describeRetention(merged)}`,
    "下一次清理时生效（不需要重启）。",
  ].join("\n");
}
