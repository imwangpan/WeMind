import fs from "node:fs";
import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";
import {
  awaitTaskAck,
  type TaskAck,
  writeTaskCmd as writeTaskCommand,
} from "../../tasks/task-inbox.js";
import { daemonAlive, pickKey, requireDaemonAlive } from "../cli-context.js";
import { renderTaskTable } from "../../tasks/task-table.js";

// ===== 本地任务命令（文件桥）：写 task-inbox/*.json，由 daemon 扫描执行；状态读 task-state.json，结果读 task-out/*.json =====

/** 普通任务命令的答复等待上限（派发另有更长的上限）。 */
const TASK_ACK_TIMEOUT_MS = 5000;
/** 派发要等「起进程有结果」：冷启动一个 agent 可能要几十秒。 */
const TASK_DISPATCH_ACK_TIMEOUT_MS = 30_000;
/** 恢复任务最多会依次试 session/load、session/resume 两次，按每次加载上限留足等待时间。 */
function taskRestoreAckTimeoutMs(): number {
  const loadMs = Number(process.env.WEMIND_WORKER_LOAD_MS) || 120_000;
  return loadMs * 2 + 30_000;
}

/**
 * 原子写一个命令文件到收件箱（临时文件 + rename，避免 daemon 读到半截）；返回本次命令的答复编号。
 * `expiresAt` 与 CLI 自己的等待上限一致：到点 CLI 就不等了，daemon 也不该再执行。
 */
function writeTaskCmd(
  key: string,
  obj: Record<string, unknown>,
  timeoutMs: number = TASK_ACK_TIMEOUT_MS,
): string {
  return writeTaskCommand(accountDir(key), {
    ...obj,
    expiresAt: Date.now() + timeoutMs,
  });
}

/**
 * 把任务答复翻成 CLI 文案与成败（导出仅供单测）。
 * `ok=false` = daemon 明确拒绝/失败（达上限、「没有 #9 号任务」），文案照打，但调用方要把退出码置 1；
 * 等不到答复不算失败（老版 daemon / 刚启动），只多一句说明。
 */
export function taskAckOutcome(
  a: Pick<TaskAck, "ok" | "text"> | null,
  fallback: string,
  opts: { timeoutFailed?: boolean; timeoutText?: string } = {},
): { text: string; failed: boolean } {
  if (!a)
    return {
      text:
        opts.timeoutText ??
        `${fallback}\n（没等到 daemon 答复：它可能还在运行旧版本，或刚启动。用 task-list / task-status 核对实际状态。）`,
      failed: opts.timeoutFailed ?? false,
    };
  return { text: a.text || fallback, failed: !a.ok };
}

/**
 * 等这次命令的答复（daemon 把真实结果写进 `task-out/<id>.json`）。
 * 三种情形分得很清楚：
 *  - 有答复、有文案 → 打印 daemon 的那句话（失败原因、「没有 #9 号任务」这类只有它知道的事）；
 *  - 有答复、文案为空 → 命令成功但没有额外要说的，用调用方自己那句话（**立刻**，不干等）；
 *  - 没有答复 → 老版 daemon 不认这条通道（或它正在退出）：回退到「已发送」措辞并说明一句，
 *    不把「没等到」当成「成功了」——达上限被拒与「派发成功」在旧措辞里长得一模一样。
 */
async function taskOutcome(
  key: string,
  ackId: string,
  fallback: string,
  timeoutMs = TASK_ACK_TIMEOUT_MS,
  /** false 时不动 process.exitCode：调用方（如 agent verify --json）自己按整体结果设退出码。 */
  exitCode = true,
  opts: { timeoutFailed?: boolean; timeoutText?: string } = {},
): Promise<string> {
  const o = taskAckOutcome(await awaitTaskAck(accountDir(key), ackId, timeoutMs), fallback, opts);
  if (o.failed && exitCode) process.exitCode = 1; // daemon 明确拒绝/失败（达上限、没有 #9 号任务）：文案照打，退出码非 0
  return o.text;
}

export function resolveTaskCwd(cwd: string | undefined, base: string = process.cwd()): string {
  const p = path.resolve(base, cwd || ".");
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    throw new Error(`工作目录不存在：${p}`);
  }
  if (!st.isDirectory()) throw new Error(`--cwd 不是目录：${p}`);
  return p;
}

export async function cmdTask(
  text: string,
  cwd: string | undefined,
  sel?: string,
  agentKey?: string,
  /** false 时不动 process.exitCode（调用方按整体结果自己设）。 */
  setExit = true,
): Promise<string> {
  if (!text) throw new Error('用法: task "<任务描述>" [--cwd 目录] [--agent <名字>] [<key|label>]');
  const key = pickKey(sel);
  requireDaemonAlive(key);
  // 不传 --cwd 时不要拿 CLI 当前目录顶替：daemon 会使用该账号的 worker 默认工作区。
  const useCwd = cwd ? resolveTaskCwd(cwd) : undefined;
  // 答复等 daemon：**起进程有结果之后**它才发（达上限/agent 起不来是那时才知道的），
  // 所以这里不能自己编「已派发」——旧写法轮询 task-state.json 的 active，会把「达上限被拒」和
  // 甚至上一条任务的编号报成成功。
  const ackId = writeTaskCmd(
    key,
    {
      kind: "dispatch",
      text,
      ...(useCwd ? { cwd: useCwd } : {}),
      ...(agentKey ? { agent: agentKey } : {}),
    },
    TASK_DISPATCH_ACK_TIMEOUT_MS,
  );
  return await taskOutcome(
    key,
    ackId,
    `已发送任务（cwd=${useCwd ?? "账号默认 worker 工作区"}）。看进展用 task-list。`,
    // 派发的答复要等「起进程有结果」：冷启动一个 agent 可能要几十秒，等得久一点好过说假话
    TASK_DISPATCH_ACK_TIMEOUT_MS,
    setExit,
  );
}

/** 任务编号必须是正整数：0/负数以前被当成「没给编号」，会落到唯一那条任务上（发错目标）。 */
export function parseTaskId(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`任务编号必须是正整数：${raw}`);
  return n;
}

/**
 * `task-reply` 的位置参数解析：编号与正文**可以分开写，也可以挤在一个参数里**。
 *   ① `task-reply "#3 内容"`   → 编号 3 + 正文「内容」
 *   ② `task-reply "#3" "内容"` → 同上（2026-11-14 放宽：以前这种拆法会把「内容」当成账号名，再报「正文为空」）
 *   ③ `task-reply 3 "内容"`    → 同上
 *   ④ `task-reply "内容"`      → 不给编号（回唯一那条任务）
 * 只给编号、没给正文时直接报错并写出正确写法：旧行为会把 `#3` 本身当正文发给唯一那条任务（静默错发）。
 */
export function parseTaskReplyArgs(rest: string[]): { text: string; sel?: string; id?: number } {
  const [first = "", second, third] = rest;
  const m = first.match(/^[#＃](\d+)\s*([\s\S]*)$/);
  if (!m) {
    if (second !== undefined && /^\d+$/.test(first))
      return { text: second, sel: third, id: parseTaskId(first) };
    return { text: first, sel: second };
  }
  const id = parseTaskId(m[1]);
  if (m[2].trim()) return { text: m[2], sel: second, id };
  if (second !== undefined) return { text: second, sel: third, id };
  throw new Error(
    `task-reply：只给了编号 ${first}、没给正文。写成 \`task-reply ${first} "正文"\` 或 \`task-reply "${first} 正文"\`。`,
  );
}

export async function cmdTaskReply(text: string, sel?: string, id?: number): Promise<string> {
  if (!text)
    throw new Error(
      'task-reply 需要非空正文。可用：task-reply <编号> "正文" ｜ task-reply "#编号 正文" ｜ task-reply "#编号" "正文" ｜ task-reply "正文"（回唯一那条任务）',
    );
  const key = pickKey(sel);
  requireDaemonAlive(key);
  const ackId = writeTaskCmd(key, { kind: "reply", text, ...(id ? { id } : {}) });
  return await taskOutcome(key, ackId, `已发送给任务${id ? ` #${id}` : ""}：${text.slice(0, 40)}`);
}

/**
 * 停止/结束共用的实现：`mode` 决定发哪条指令——"stop" 只叫停这一轮（不杀不删），"end" 杀进程 + 删记录。
 * 两条 CLI 各走一个名字，别再把两者混在 `task-stop` 上。
 */
async function cmdTaskStopOrEnd(
  mode: "stop" | "end",
  sel?: string,
  id?: number | "all" | number[],
): Promise<string> {
  const key = pickKey(sel);
  requireDaemonAlive(key);
  const ackId = writeTaskCmd(key, {
    kind: mode,
    ...(Array.isArray(id) ? { ids: id } : id ? { id } : {}),
  });
  const verb = mode === "stop" ? "停止任务" : "结束任务";
  const fallback = Array.isArray(id)
    ? `已发送「${verb} ${id.join("、")}」指令。`
    : id === "all"
      ? `已发送「全部${mode === "stop" ? "停止" : "结束"}」指令。`
      : `已发送「${verb}${id ? ` ${id}` : ""}」指令。`;
  return await taskOutcome(key, ackId, fallback);
}

/** `task-stop`：只叫停这一轮（发 session/cancel），不杀进程、不清会话、不删记录。 */
export async function cmdTaskStop(sel?: string, id?: number | "all" | number[]): Promise<string> {
  return await cmdTaskStopOrEnd("stop", sel, id);
}

/** `task-end`：结束任务（杀进程 + 删记录，连「待继续」的一起清）。 */
export async function cmdTaskEnd(sel?: string, id?: number | "all" | number[]): Promise<string> {
  return await cmdTaskStopOrEnd("end", sel, id);
}

/**
 * `task-resume-all`：与微信「全部继续」同一实现（`resumeAllInterrupted()`）——把停在半路的任务全部拉起来并行跑。
 * 与 `task-reply`/`task-stop`/`task-end` 一样经 `task-inbox/` 交给 daemon：状态在 daemon 进程里，CLI 不能自己改。
 */
export async function cmdTaskResumeAll(sel?: string): Promise<string> {
  const key = pickKey(sel);
  requireDaemonAlive(key);
  const ackId = writeTaskCmd(key, { kind: "resumeAll" });
  return await taskOutcome(key, ackId, "已提交「待继续」的全部任务，能不能起来看随后的推送。");
}

/** `task-handoff`：把本地 Agent 的未完成会话交给 WeMind 任务（等待微信继续）。 */
export async function cmdTaskHandoff(
  sessionId: string,
  opts: { agent?: string; cwd?: string; summary?: string } = {},
  sel?: string,
): Promise<string> {
  const key = pickKey(sel);
  requireDaemonAlive(key);
  const sid = sessionId.trim();
  if (!sid) return "❌ 需要会话 ID：wemind task-handoff <session-id> [<key|label>]";
  const timeoutMs = 15_000;
  const ackId = writeTaskCmd(
    key,
    {
      kind: "handoff",
      sessionId: sid,
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.summary ? { summary: opts.summary } : {}),
    },
    timeoutMs,
  );
  return await taskOutcome(key, ackId, `已提交会话 ${sid} 的移交请求。`, timeoutMs, true, {
    timeoutFailed: true,
    timeoutText: `❌ 移交请求结果未确认：等了 ${Math.round(timeoutMs / 1000)} 秒没等到 daemon 答复。用 task-list 核对。`,
  });
}

/** `task-computer-continue`：把任务交回电脑继续，返回本地恢复会话的命令。 */
export async function cmdTaskComputerContinue(id: number, sel?: string): Promise<string> {
  const key = pickKey(sel);
  requireDaemonAlive(key);
  if (!Number.isInteger(id) || id <= 0)
    return "❌ 需要任务编号：wemind task-computer-continue <编号>";
  const ackId = writeTaskCmd(key, { kind: "computerContinue", id });
  return await taskOutcome(key, ackId, `已请求把 #${id} 号任务交回电脑继续。`);
}

/**
 * `task-restore`：带编号恢复已结束任务（接回原会话，状态变为「等你回复」，不自动运行）；
 * 带关键词或不带参数只列出候选。与其它任务命令一样经 `task-inbox/` 交给 daemon 执行。
 */
export async function cmdTaskRestore(id?: number, query?: string, sel?: string): Promise<string> {
  const key = pickKey(sel);
  requireDaemonAlive(key);
  const timeoutMs = taskRestoreAckTimeoutMs();
  const ackId = writeTaskCmd(
    key,
    {
      kind: "restore",
      ...(id !== undefined ? { id } : {}),
      ...(query ? { query } : {}),
    },
    timeoutMs,
  );
  const fallback = id
    ? `已请求恢复 #${id} 号任务。`
    : query
      ? `已查找包含「${query}」的已结束任务。`
      : "已查找最近的已结束任务。";
  return await taskOutcome(key, ackId, fallback, timeoutMs, true, {
    timeoutFailed: true,
    timeoutText: `❌ 恢复/搜索请求结果未确认：等了 ${Math.round(timeoutMs / 1000)} 秒没等到 daemon 答复。可能仍在加载原会话，也可能 daemon 没在跑新版本；先用「任务列表」或「恢复任务 <关键词>」核对，别重复发。`,
  });
}

type WmTaskRow = {
  id: number;
  userId: string;
  agent: string;
  status: string;
  turns: number;
  startedAt: number;
  lastOutput?: string;
  cwd?: string;
  usage?: { used: number; size: number; at: number };
};

/**
 * 读任务表（daemon 没跑也能读：文件就是唯一真相）。
 * 先看 `tasks.json`——那是任务表的**持久**副本（重启后也在，编号跨重启不归零）；
 * 老版本只写过 `task-state.json`（状态记录），仍兼容读它。
 */
function readTaskRows(key: string): WmTaskRow[] | null {
  const dir = accountDir(key);
  for (const name of ["tasks.json", "task-state.json"]) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8")) as {
        tasks?: WmTaskRow[];
      };
      if (Array.isArray(s.tasks)) return s.tasks;
    } catch {
      /* 换下一个 */
    }
  }
  return null;
}

export function cmdTaskList(sel?: string, limit?: number): string {
  const key = pickKey(sel);
  const rows = readTaskRows(key);
  if (!rows)
    return `账号 ${key}：无任务表（tasks.json / task-state.json 都不存在，daemon 没运行过多任务）。`;
  // 任务表是 daemon 的活状态：它没在跑（或还在跑旧版）时，表里的「运行中」只是上次留下的，别当成现在时。
  const stale = daemonAlive(key)
    ? ""
    : "\n（daemon 未运行：以下状态是它上次留下的记录；没完成的任务会在下次启动时转为「待继续」，回「#<编号> 继续」可续跑。）";
  if (!rows.length) return `账号 ${key}：当前没有任务。${stale}`;
  const shown = limit ? rows.slice(-limit) : rows;
  const table = renderTaskTable(
    shown.map((t) => ({
      id: t.id,
      agent: t.agent,
      status: t.status,
      turns: t.turns,
      ...(t.startedAt ? { startedAt: t.startedAt } : {}),
      ...(t.lastOutput ? { lastOutput: t.lastOutput } : {}),
      ...(t.usage ? { usage: t.usage } : {}),
    })),
  );
  const count = shown.length === rows.length ? `${rows.length}` : `${shown.length}/${rows.length}`;
  return `账号 ${key} 任务（${count} 条）：\n${table}${stale}`;
}

export function cmdTaskStatus(sel?: string): string {
  const key = pickKey(sel);
  const rows = readTaskRows(key);
  if (rows && rows.length) return cmdTaskList(sel);
  const stateFile = path.join(accountDir(key), "task-state.json");
  let s: {
    active?: boolean;
    status?: string;
    turns?: number;
    startedAt?: number;
    lastOutput?: string;
  };
  try {
    s = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
  } catch {
    return `账号 ${key}：无任务状态（task-state.json 不存在，daemon 可能没运行过任务）。`;
  }
  if (!s.active) return `账号 ${key}：当前无活跃任务（idle）。`;
  const since = s.startedAt ? `${Math.round((Date.now() - s.startedAt) / 1000)}s` : "?";
  return [
    `账号 ${key} 任务状态：`,
    `  状态：${s.status}  轮次：${s.turns ?? 0}  已运行：${since}`,
    `  最近结果：${s.lastOutput ? s.lastOutput.slice(0, 300) : "（无）"}`,
  ].join("\n");
}
