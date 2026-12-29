/**
 * 任务的三种渲染共用这一层：状态 → 图标/中文、时长、按显示宽度截断，外加「只看条数」的总览。
 *
 * 微信侧（`renderTaskList()`）输出 markdown 表格，由客户端排版、可左右滑动；
 * CLI 侧（`renderTaskTable()`）输出**自己算好列宽的纯文本表格**——终端不渲染 markdown，
 * 直接打 `| a | b |` 只会看到一堆管道符，所以这里按显示宽度补齐/截断，画一张终端里能对齐的表。
 * 微信发的裸「任务」（`renderTaskOverview()`）只要一个数字和几条常用指令，不贴每行输出。
 */

import { formatUsage, type Usage } from "../shared/usage.js";

export type TaskRow = {
  id: number;
  agent: string;
  status: string;
  turns: number;
  startedAt?: number;
  lastOutput?: string;
  usage?: Usage;
};

/** 任务列表里的状态图标：手机上一眼能分出「在跑 / 等你 / 停住」。 */
export const STATUS_ICON: Record<string, string> = {
  pending: "⏳",
  running: "▶️",
  waiting: "💬",
  interrupted: "⏸️",
  on_computer: "🖥️",
};

export const STATUS_LABEL: Record<string, string> = {
  pending: "待开始",
  running: "运行中",
  waiting: "等你回复",
  interrupted: "待继续",
  on_computer: "待电脑继续",
};

/** 未知状态原样显示，别把新状态显示成空白。 */
export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

/** 毫秒 → `12s` / `3m` / `2h5m`（小时以上带分钟，方便判断「挂多久了」）。 */
export function since(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

// 组合符、零宽字符、变体选择符不占列（`⏸️` 是 U+23F8 + U+FE0F）。
// 用码点区间而不是正则字符类：组合符写在字符类里会被 lint 当成「误用」并报错。
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  );
}

/** 宽字符：CJK、全角、谚文、emoji。终端里都占 2 列。 */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x17000 && cp <= 0x18aff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * 显示宽度：中日韩与 emoji 算 2 列，其余算 1 列。
 * 终端是等宽的，只有按这个口径补齐，表格才对得齐（`str.length` 会把「待继续」算成 3，直接歪）。
 */
export function displayWidth(text: string): number {
  const chars = [...text];
  let width = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0) ?? 0;
    // `⏸️` = U+23F8 + U+FE0F：带变体选择符的是「emoji 呈现」，终端按 2 列画，基准字符本身是 1 列。
    if (chars[i + 1]?.codePointAt(0) === 0xfe0f) {
      width += 2;
      i += 1;
      continue;
    }
    if (isZeroWidth(cp)) continue;
    width += isWide(cp) ? 2 : 1;
  }
  return width;
}

/** 按显示宽度截断，超出时用 `…` 收尾（不切断代理对）。 */
export function truncateToWidth(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  const budget = Math.max(1, max - 1);
  let out = "";
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = isZeroWidth(cp) ? 0 : isWide(cp) ? 2 : 1;
    if (width + w > budget) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

function pad(text: string, width: number, align: "left" | "right" = "left"): string {
  const fill = " ".repeat(Math.max(0, width - displayWidth(text)));
  return align === "right" ? fill + text : text + fill;
}

/**
 * CLI 的 `task-list`：一张对齐的纯文本表格。
 *
 * 为什么不直接用微信那串 markdown：终端不渲染表格语法，`|` 和 `---` 会原样出现；
 * 这里按显示宽度算好每列，用 `│` 分隔、`─` 画表头线，看起来才是「表」。
 * 状态列只写中文不写图标：`▶️`/`⏸️` 在部分终端里宽度是 1 也可能是 2，一格错整行歪。
 */
export function renderTaskTable(
  rows: TaskRow[],
  opts: { recentWidth?: number; now?: number } = {},
): string {
  if (!rows.length) return "（没有任务）";
  const recentWidth = opts.recentWidth ?? 40;
  const now = opts.now ?? Date.now();
  // 单元格内容不能带换行/制表符，否则整行错位。
  const clean = (x: string): string => x.replace(/\s+/g, " ").trim();
  const body = rows.map((r) => ({
    id: `#${r.id}`,
    status: statusLabel(r.status),
    recent: r.lastOutput ? truncateToWidth(clean(r.lastOutput), recentWidth) : "—",
    usage: formatUsage(r.usage),
    agent: clean(r.agent),
    turns: String(r.turns),
    age: r.startedAt ? since(now - r.startedAt) : "—",
  }));
  const head = {
    id: "任务",
    status: "状态",
    recent: "最近结果",
    usage: "用量",
    agent: "Agent",
    turns: "轮次",
    age: "时长",
  };
  const cols = ["id", "status", "recent", "usage", "agent", "turns", "age"] as const;
  const widths = Object.fromEntries(
    cols.map((c) => [c, Math.max(displayWidth(head[c]), ...body.map((b) => displayWidth(b[c])))]),
  ) as Record<(typeof cols)[number], number>;
  const line = (row: Record<string, string>): string =>
    ` ${cols
      .map((c) => pad(row[c]!, widths[c], c === "turns" || c === "usage" ? "right" : "left"))
      .join(" │ ")}`;
  const rule = `─${cols.map((c) => "─".repeat(widths[c])).join("─┼─")}`;
  // 表头也走同一行渲染，宽度全列后一定对得齐。
  return [line(head), rule, ...body.map((b) => line(b))].map((l) => l.trimEnd()).join("\n");
}

/**
 * 微信里的「任务」：先回条数（按状态分开），再给常用指令。
 *
 * 与「任务列表」分工：这个只回答「现在有多少」，不贴每行输出——手机上先看到数字，不用横滑一张表。
 * 收 `TaskRow[]` 而不是自己查库，是为了和上面两张表共用同一份「状态 → 中文」口径。
 */
export function renderTaskOverview(tasks: { status: string }[]): string {
  const count = (status: string): number => tasks.filter((t) => t.status === status).length;
  // 为 0 的状态不显示：一句话里塞四个「0 条」看不出重点。
  const parts = ["running", "waiting", "pending", "interrupted", "on_computer"]
    .map((s) => ({ s, n: count(s) }))
    .filter((x) => x.n > 0)
    .map((x) => `${statusLabel(x.s)} ${x.n}`);
  const head = tasks.length
    ? `📋 一共有 ${tasks.length} 条任务：${parts.join("、")}`
    : "📋 现在没有任务。";
  const lines = [
    head,
    "",
    "常用指令：",
    "`任务列表` 看每条任务的编号、状态、最近结果",
    "`任务 <agent 名>：正文` 派新任务（不带 agent 名就沿用默认 agent）",
    "`#<编号> 正文` 给某条任务回话",
    "`#<编号>` 设为收件人：之后的文字、图片、文件都交给它",
    "`结束任务 <编号>`｜`结束全部任务`",
  ];
  if (count("interrupted")) lines.push("`全部继续` 把「待继续」的任务全部恢复运行");
  if (count("on_computer"))
    lines.push("`电脑继续 <编号>` 看如何在电脑上接着做「待电脑继续」的任务");
  return lines.join("\n");
}
