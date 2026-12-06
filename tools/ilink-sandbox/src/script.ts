/**
 * 剧本：一条按时间顺序执行的事件清单。正常链路和故障注入共用同一套步骤，
 * 区别只在于剧本里有没有 `fault` —— 否则两份实现一定会漂移。
 */

import fs from "node:fs";
import path from "node:path";

import type { QuoteSpec } from "./fixtures.js";
import type { FaultKind } from "./server.js";
import { MEDIA_KINDS, type SandboxMediaKind } from "./media.js";

export type ScriptStep =
  /** 模拟用户发一条文本（走真实入站报文，daemon 会真轮询到它）。 */
  | { send: string; from?: string; quote?: QuoteSpec }
  /**
   * 模拟用户发一条带媒体的消息（图片/文件/视频/语音）。
   * `file` 不给就用内置夹具（1×1 PNG / 一小段文本 / 假 mp4 / 假 silk）；`text` 是同时带的一句正文。
   */
  | { sendMedia: { kind: SandboxMediaKind; file?: string; text?: string; quote?: QuoteSpec } }
  /** 等待若干毫秒，给 daemon + Agent 留出处理时间。 */
  | { wait: number }
  /** 排一个故障；`times` 不传=生效一次，传 Infinity 需要 JSON 里写 -1（-1 当永久）。 */
  | { fault: FaultKind; times?: number }
  /** 清掉所有排着的故障。 */
  | { clearFaults: true }
  /** 重启 daemon（同一个账号目录再启一遍），等它重新接上长轮询再继续。 */
  | { restart: true }
  /** 往 transcript 里写一条备注（给读时间线的人/AI 看）。 */
  | { note: string };

export interface SandboxScript {
  /** 剧本名，仅用于 transcript 与报告。 */
  name?: string;
  /** 空闲长轮询挂起时长；默认取实测 18250。调小能让「等 Agent 回复」的剧本跑得快一点。 */
  emptyPollMs?: number;
  /** 全部步骤跑完后再等多久收尾（默认 8000）。 */
  settleMs?: number;
  steps: ScriptStep[];
}

const FAULT_KINDS: FaultKind[] = ["invalid-cursor", "session-timeout", "http-500", "send-limit"];

/** 从文件路径或内联 JSON 读剧本。内联时以 `{` 开头，方便一次性验证。 */
export function loadScript(spec: string): { script: SandboxScript; source: string } {
  const inline = spec.trim().startsWith("{");
  const text = inline ? spec : fs.readFileSync(path.resolve(spec), "utf-8");
  const parsed: unknown = JSON.parse(text);
  return {
    script: normalizeScript(parsed, inline ? "<inline>" : path.resolve(spec)),
    source: spec,
  };
}

/** 校验并补默认值：剧本写错时立刻报清楚是哪一步，别等跑一半才发现。 */
export function normalizeScript(input: unknown, source: string): SandboxScript {
  if (!input || typeof input !== "object") throw new Error(`剧本 ${source} 不是对象`);
  const raw = input as Record<string, unknown>;
  if (!Array.isArray(raw.steps)) throw new Error(`剧本 ${source} 缺 steps 数组`);
  const steps = raw.steps.map((step, index) => normalizeStep(step, `${source} 第 ${index + 1} 步`));
  const script: SandboxScript = { steps };
  if (typeof raw.name === "string") script.name = raw.name;
  if (typeof raw.emptyPollMs === "number") script.emptyPollMs = raw.emptyPollMs;
  if (typeof raw.settleMs === "number") script.settleMs = raw.settleMs;
  return script;
}

function normalizeStep(step: unknown, where: string): ScriptStep {
  if (!step || typeof step !== "object") throw new Error(`${where} 不是对象`);
  const value = step as Record<string, unknown>;
  if (typeof value.send === "string") {
    const step: { send: string; from?: string; quote?: QuoteSpec } = { send: value.send };
    if (typeof value.from === "string") step.from = value.from;
    const quote = normalizeQuote(value.quote, where);
    if (quote) step.quote = quote;
    return step;
  }
  if (typeof value.wait === "number") return { wait: value.wait };
  if (value.sendMedia && typeof value.sendMedia === "object") {
    const spec = value.sendMedia as Record<string, unknown>;
    const kind = spec.kind;
    if (!MEDIA_KINDS.includes(kind as SandboxMediaKind)) {
      throw new Error(
        `${where} 的 sendMedia.kind 只能是 ${MEDIA_KINDS.join(" / ")}，实际是 ${String(kind)}`,
      );
    }
    const media: { kind: SandboxMediaKind; file?: string; text?: string; quote?: QuoteSpec } = {
      kind: kind as SandboxMediaKind,
    };
    if (typeof spec.file === "string") media.file = spec.file;
    if (typeof spec.text === "string") media.text = spec.text;
    const quote = normalizeQuote(spec.quote, where);
    if (quote) media.quote = quote;
    return { sendMedia: media };
  }
  if (typeof value.note === "string") return { note: value.note };
  if (value.clearFaults === true) return { clearFaults: true };
  if (value.restart === true) return { restart: true };
  if (typeof value.fault === "string") {
    if (!FAULT_KINDS.includes(value.fault as FaultKind)) {
      throw new Error(`${where} 的 fault 只能是 ${FAULT_KINDS.join(" / ")}，实际是 ${value.fault}`);
    }
    const kind = value.fault as FaultKind;
    if (typeof value.times !== "number") return { fault: kind };
    return { fault: kind, times: value.times < 0 ? Infinity : value.times };
  }
  throw new Error(
    `${where} 认不出：需要 send / sendMedia / wait / fault / clearFaults / restart / note 之一`,
  );
}

/** `quote` 只能是 `{ title?, text?, svrId? }`；写错字段直接报错，不静静地当成没写。 */
function normalizeQuote(input: unknown, where: string): QuoteSpec | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object") throw new Error(`${where} 的 quote 不是对象`);
  const raw = input as Record<string, unknown>;
  const quote: QuoteSpec = {};
  for (const key of ["title", "text", "svrId"] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "string") throw new Error(`${where} 的 quote.${key} 必须是字符串`);
    quote[key] = v;
  }
  if (Object.keys(quote).length === 0)
    throw new Error(`${where} 的 quote 至少要给 title / text / svrId`);
  return quote;
}
