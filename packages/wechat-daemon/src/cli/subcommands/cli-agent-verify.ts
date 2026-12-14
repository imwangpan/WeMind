import fs from "node:fs";
import path from "node:path";

import { accountDir, getDefaultKey, listAccounts } from "@wemind/wechat-ilink-core";

import { validateAgentDefinition } from "../../agents/agent-definition.js";
import { findAgentDefinition, findBrokenAgentDefinition } from "../../agents/agent-registry.js";
import { cmdBrainSwitch } from "./cli-brain.js";
import { checkTarget } from "./cli-agent.js";
import { cmdTask, cmdTaskEnd } from "./cli-task.js";
import { pickKey } from "../cli-context.js";

/**
 * `wemind agent verify <name>`：把「接上了」验到底。
 *
 * 单有握手绿灯不算接入成功：第一句真实对话可能卡在免审批（sessionMode）、MCP 投递或图片上。
 * 这里四步走完才算：定义有效 → 真机握手 → 派一个真任务并等到首轮回话 → 从 daemon.log 核对四行。
 * 默认**不切换**大脑；只有用户明确要求时才加 `--switch`。
 */
const VERIFY_PROMPT = "只回复 OK";
/** 固定四步的名字，提前失败时也按这个列表列出没跑到的步骤。 */
const VERIFY_STEPS = ["定义有效", "真机握手", "任务通道", "日志核对"] as const;
const VERIFY_USAGE = `用法：
  wemind agent verify <name|文件.json> [--switch] [--deep] [--wait <秒>] [--timeout <毫秒>] [--key <key|label>] [--json]`;

type VerifyOpts = {
  switch: boolean;
  deep: boolean;
  waitMs: number;
  timeoutMs?: number;
  key?: string;
  json: boolean;
  keepTask: boolean;
};

type StepResult = { id: number; title: string; ok: boolean; detail: string; skipped?: boolean };

/** 单测注入点：默认就是真实实现，生产路径与测试走同一段逻辑。 */
export type VerifyDeps = {
  check?: typeof checkTarget;
  dispatch?: (text: string, key: string, name: string) => Promise<string>;
  endTask?: (key: string, id: number) => Promise<string>;
  switchTo?: (name: string, key: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  readState?: (key: string) => unknown;
  logTail?: (key: string, from: number) => string | undefined;
  logSize?: (key: string) => number;
};

function parseOpts(rest: string[]): { opts: VerifyOpts; target?: string } {
  const opts: VerifyOpts = {
    switch: false,
    deep: false,
    waitMs: 120_000,
    json: false,
    keepTask: false,
  };
  let target: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = (): string => {
      const v = rest[i + 1];
      if (v === undefined || v === "" || v.startsWith("--"))
        throw new Error(`${arg} 缺少参数值\n${VERIFY_USAGE}`);
      i += 1;
      return v;
    };
    if (arg === "--switch") opts.switch = true;
    else if (arg === "--deep") opts.deep = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--keep-task") opts.keepTask = true;
    else if (arg === "--wait") {
      const raw = value();
      const sec = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(sec) || sec <= 0)
        throw new Error(`--wait 需要大于 0 的秒数（收到「${raw}」）\n${VERIFY_USAGE}`);
      opts.waitMs = sec * 1000;
    } else if (arg === "--timeout") {
      const raw = value();
      const ms = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(ms) || ms <= 0)
        throw new Error(`--timeout 需要大于 0 的毫秒数（收到「${raw}」）\n${VERIFY_USAGE}`);
      opts.timeoutMs = ms;
    } else if (arg === "--key") opts.key = value();
    else if (arg.startsWith("--")) throw new Error(`未知参数「${arg}」\n${VERIFY_USAGE}`);
    else if (target === undefined) target = arg;
    else throw new Error(`verify 只接受一个名字或文件：${rest.join(" ")}`);
  }
  return { opts, ...(target !== undefined ? { target } : {}) };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8").replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

/** 账号目录：WECHAT_DATA_DIR 优先（演练台账号不在 accounts.json 里，accountDir(key) 找不到它）。 */
function stateDir(key: string): string {
  return process.env.WECHAT_DATA_DIR?.trim() || accountDir(key);
}

/** 任务状态（daemon 每轮结束都会写 task-state.json；用它判断「首轮真的回话了」）。 */
function defaultReadState(key: string): unknown {
  return readJson(path.join(stateDir(key), "task-state.json"));
}

function logPath(key: string): string {
  return path.join(stateDir(key), "daemon.log");
}

function defaultLogSize(key: string): number {
  try {
    return fs.statSync(logPath(key)).size;
  } catch {
    return 0;
  }
}

function defaultLogTail(key: string, from: number): string | undefined {
  try {
    const buf = fs.readFileSync(logPath(key));
    return buf.subarray(Math.min(from, buf.length)).toString("utf-8");
  } catch {
    return undefined;
  }
}

/** 定义文件里的 name（用于「文件已校验但还没安装」时告诉用户下一步）。 */
function definitionNameOf(target: string): string | undefined {
  const found = findAgentDefinition(target);
  if (found) return found.name;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.resolve(target), "utf-8").replace(/^\uFEFF/, ""),
    );
    const result = validateAgentDefinition(parsed);
    return result.ok ? result.value.name : undefined;
  } catch {
    return undefined;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type FirstReply = { ok: boolean; detail: string; taskId?: number };

async function waitFirstReply(
  key: string,
  name: string,
  startedAt: number,
  opts: VerifyOpts,
  deps: VerifyDeps,
): Promise<FirstReply> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const readState = deps.readState ?? defaultReadState;
  const deadline = Date.now() + opts.waitMs;
  let last: { id?: number; status?: string; turns?: number } = {};
  while (Date.now() < deadline) {
    const state = readState(key) as { tasks?: Array<Record<string, unknown>> } | undefined;
    const hit = (state?.tasks ?? []).find(
      (t) =>
        String(t.agent ?? "").toLowerCase() === name.toLowerCase() &&
        Number(t.startedAt ?? 0) >= startedAt - 5_000,
    );
    if (hit) {
      const id = Number(hit.id);
      const turns = Number(hit.turns ?? 0);
      const output = typeof hit.lastOutput === "string" ? hit.lastOutput.trim() : "";
      if (turns > 0 || output) {
        const preview = output.length > 60 ? `${output.slice(0, 60)}…` : output;
        return {
          ok: true,
          detail: `任务 #${id} 首轮已回话${preview ? `：${preview}` : ""}`,
          taskId: id,
        };
      }
      last = { id, status: String(hit.status ?? ""), turns };
      if (hit.status === "interrupted")
        return { ok: false, detail: `任务 #${id} 被中断（进程没起来或中途退出）`, taskId: id };
    }
    await sleep(1_000);
  }
  const waited = Math.round(opts.waitMs / 1000);
  return {
    ok: false,
    detail: last.id
      ? `等了 ${waited}s，任务 #${last.id} 还没回话（status=${last.status || "?"}）`
      : `等了 ${waited}s，没等到这次派发的任务（daemon 可能没在跑，或任务被拒）`,
    ...(last.id ? { taskId: last.id } : {}),
  };
}

/** 四行日志核对：spawn <name> worker → initialized → session/new ok → prompt ok，且顺序递增。 */
export function checkWorkerLog(text: string, name: string): { ok: boolean; missing: string[] } {
  const patterns: Array<[string, RegExp]> = [
    [`spawn ${name} worker`, new RegExp(`spawn ${escapeRe(name)} worker`)],
    ["initialized", /initialized/],
    ["session/new ok", /session\/new ok/],
    ["prompt ok", /prompt ok/],
  ];
  const missing: string[] = [];
  let from = 0;
  for (const [label, re] of patterns) {
    const idx = text.slice(from).search(re);
    if (idx < 0) missing.push(label);
    else from += idx + 1;
  }
  return { ok: missing.length === 0, missing };
}

function accountLine(key: string): string {
  const accounts = listAccounts();
  const me = accounts.find((a) => a.key === key);
  const def = getDefaultKey();
  const defLabel = accounts.find((a) => a.key === def)?.label ?? def ?? "无";
  const others = accounts.filter((a) => a.key !== key).map((a) => a.key);
  return [
    me
      ? `账号：${key}（${me.label}）`
      : `账号：${key}（来自 WECHAT_DATA_DIR，未登记在 accounts.json）`,
    `默认账号：${def ?? "无"}${def ? `（${defLabel}）` : ""}${me ? "" : "，未改动"}`,
    others.length ? `其它账号未改动：${others.join("、")}` : "没有其它账号",
  ].join(" · ");
}

/** `--switch` 成功时追加的第五步：编号接在四步之后，标题固定，`total` 随之变成 5。 */
const SWITCH_STEP = { id: VERIFY_STEPS.length + 1, title: "切换大脑" } as const;

function renderText(name: string, key: string, steps: StepResult[], extra: string[]): string {
  const ok = steps.every((s) => s.ok || s.skipped);
  const total = Math.max(VERIFY_STEPS.length, steps.length);
  const switched = steps.some((s) => s.id === SWITCH_STEP.id);
  const head = `${ok ? "✅" : "❌"} agent verify：${name}（共 ${total} 步，${steps.filter((s) => s.ok).length} 步通过）`;
  const lines = [head];
  for (const s of steps) {
    const mark = s.skipped ? "⏭️" : s.ok ? "✅" : "❌";
    lines.push(`  ${s.id}/${total} ${s.title} ${mark} ${s.detail}`);
  }
  // 提前停时把没跑到的步骤也列出来，否则「共 2 步」会让人以为 verify 只有两步。
  if (!ok)
    for (let i = steps.length; i < VERIFY_STEPS.length; i += 1)
      lines.push(`  ${i + 1}/${total} ${VERIFY_STEPS[i]} ⏸ 未跑到（前面先红了）`);
  lines.push(accountLine(key), ...extra);
  if (!ok) {
    lines.push("下一步：按上面第一个 ❌ 的提示改。完整流程重看 `agent guide`。");
  } else if (switched) {
    lines.push("全部完成：这个 agent 已经接上真实对话，大脑也切过去了。");
  } else {
    lines.push(
      "四步全过：这个 agent 已经能接真实对话。要切过去就加 --switch 再跑一次（或用户说「切到 " +
        name +
        "」）。",
    );
  }
  return lines.join("\n");
}

export async function cmdAgentVerify(rest: string[], deps: VerifyDeps = {}): Promise<string> {
  const { opts, target } = parseOpts(rest);
  if (!target) throw new Error(`需要 agent 名或定义文件\n${VERIFY_USAGE}`);
  const key = pickKey(opts.key);
  const check = deps.check ?? checkTarget;
  const name = definitionNameOf(target) ?? target;
  // 子命令（cmdTask / cmdTaskEnd / viaBridge）失败时会自己置 exitCode=1；这里记下来，结束时按整体结果显式设退出码。
  const baseExit = process.exitCode ?? 0;

  const steps: StepResult[] = [];
  const finish = (): string => {
    const ok = steps.every((s) => s.ok || s.skipped);
    process.exitCode = ok ? baseExit : 1;
    if (opts.json)
      return JSON.stringify(
        {
          schemaVersion: 1,
          ok,
          agent: name,
          key,
          steps,
        },
        null,
        2,
      );
    return renderText(name, key, steps, extraLines);
  };
  const extraLines: string[] = [];

  // 1/4 定义有效
  const schema = await check(target, { schemaOnly: true, key: opts.key });
  steps.push({ id: 1, title: "定义有效", ok: schema.ok, detail: schema.text.split("\n")[0]! });
  if (!schema.ok) return finish();

  // 2/4 真机握手
  const handshake = await check(target, {
    deep: opts.deep,
    key: opts.key,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  });
  steps.push({
    id: 2,
    title: "真机握手",
    ok: handshake.ok,
    detail: handshake.text.split("\n")[0]!,
  });
  if (!handshake.ok) return finish();

  // 3/4 任务通道：只对「已安装」的定义跑（派发要按名字找定义）
  const installed = findAgentDefinition(name);
  if (!installed) {
    const broken = findBrokenAgentDefinition(name);
    steps.push({
      id: 3,
      title: "任务通道",
      ok: false,
      detail: broken
        ? "本机定义解析失败（先修 JSON，再 agent add / 重写定义）"
        : "定义还没安装，无法派任务：先 `agent add <文件>` 或保存到定义目录，再重跑 verify",
    });
    return finish();
  }

  const startedAt = Date.now();
  const logFrom = (deps.logSize ?? defaultLogSize)(key);
  const dispatch =
    deps.dispatch ??
    ((text: string, k: string, n: string) => cmdTask(text, undefined, k, n, false));
  let taskId: number | undefined;
  let taskOk = false;
  let taskDetail = "";
  try {
    const ack = await dispatch(VERIFY_PROMPT, key, name);
    const m = ack.match(/#(\d+)/);
    taskId = m ? Number(m[1]) : undefined;
    const reply = await waitFirstReply(key, name, startedAt, opts, deps);
    taskOk = reply.ok;
    taskDetail = reply.detail;
    if (!taskId) taskId = reply.taskId;
  } catch (e) {
    taskDetail = e instanceof Error ? e.message : String(e);
  }
  steps.push({ id: 3, title: "任务通道", ok: taskOk, detail: taskDetail });

  // 自己派出去的任务收尾：不留在任务列表里（失败也收，避免挂一条没人看的分身）。
  if (taskId && !opts.keepTask) {
    try {
      const end = deps.endTask ?? ((k: string, id: number) => cmdTaskEnd(k, id));
      const before = process.exitCode;
      await end(key, taskId);
      process.exitCode = before; // end 失败不影响结论，也别污染退出码
    } catch {
      /* 任务已经被 daemon 收掉时 end 会报「没有这条」——不影响结论 */
    }
  }

  // 4/4 日志核对：读派发前的位置，确认这次真的起了 worker 并回了话
  const logText = (deps.logTail ?? defaultLogTail)(key, logFrom);
  if (logText === undefined) {
    steps.push({
      id: 4,
      title: "日志核对",
      ok: true,
      skipped: true,
      detail: "读不到 daemon.log，跳过",
    });
  } else {
    const log = checkWorkerLog(logText, name);
    steps.push({
      id: 4,
      title: "日志核对",
      ok: log.ok,
      detail: log.ok
        ? "spawn → initialized → session/new ok → prompt ok 全部出现"
        : `缺少：${log.missing.join(" → ")}`,
    });
  }

  const allOk = steps.every((s) => s.ok || s.skipped);
  if (allOk && opts.switch) {
    try {
      const switched = await (
        deps.switchTo ?? ((n: string, k: string) => cmdBrainSwitch(n, k, false))
      )(name, key);
      steps.push({
        ...SWITCH_STEP,
        ok: true,
        detail: switched.split("\n")[0] || `已切到 ${name}`,
      });
      extraLines.push(switched);
    } catch (e) {
      steps.push({
        ...SWITCH_STEP,
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  } else if (allOk) {
    extraLines.push(`未切换：加 --switch 才会切（或用户在微信里说「切到 ${name}」）。`);
  }
  return finish();
}

export { VERIFY_USAGE };
