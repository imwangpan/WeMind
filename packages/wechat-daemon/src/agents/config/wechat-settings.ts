import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "@wemind/wechat-ilink-core";

import {
  normalizeRetention,
  RETENTION_DAY_OPTIONS,
  type RetentionOptions,
} from "../../history/retention.js";
import { writeJsonAtomic } from "../../shared/io/atomic-json.js";

/**
 * 账号级微信行为设置（`<账号>/wechat-settings.json`）。
 *
 * 这里只放**WeMind 通道自身**的行为：同一份 Agent 配置，在微信聊天里的措辞可以比终端更精简。
 * Agent 的模型/权限/MCP/技能等属于 Agent 真实配置（或微信独享 overlay），不要往这个文件里塞。
 *
 * 每轮开始前读取，所以改完下一条消息就生效，不需要 reload 或新会话。
 */

/** 回复风格：目前只有 `concise`（精简）一档；`null` 表示不注入，行为与终端一致。 */
export type ReplyStyle = "concise";

export type MemorySettings = {
  /** 总开关；关闭后不注入记忆卡、不自动整理、不提供 memory 工具。 */
  enabled: boolean;
  dailyEnabled: boolean;
  /** 每日整理时间（本机时区，HH:MM，默认 03:00）。 */
  dailyTime: string;
  weeklyEnabled: boolean;
  /** 每周复盘：0=周日 … 6=周六（默认 0）。 */
  weeklyDay: number;
  weeklyTime: string;
  /** 已归档记忆保留天数：0=永久（默认）；超过该天数且不再被其他记忆引用的归档记忆会被清理。 */
  archivedRetentionDays: number;
  /** 后台整理使用的 ACP agent 名；null 沿用账号默认 worker（未配则回落大脑）。 */
  agent: string | null;
  /** 每周复盘完成后是否发微信短报（默认开启）。 */
  weeklyNotify: boolean;
};

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  dailyEnabled: true,
  dailyTime: "03:00",
  weeklyEnabled: true,
  weeklyDay: 0,
  weeklyTime: "04:00",
  archivedRetentionDays: 0,
  agent: null,
  weeklyNotify: true,
};

export type WechatSettings = {
  version: 1;
  replyStyle: ReplyStyle | null;
  /** brain 主动派活：auto＝允许（默认），off＝只关自动派发，不影响外部 MCP。 */
  delegation: DelegationMode;
  /** 聊天记录：是否写入、保留天数（0=永久）、体积上限（0=不限）。 */
  history: RetentionOptions;
  /** 记忆系统：总开关、每日整理、每周复盘、归档清理。 */
  memory: MemorySettings;
};

export type DelegationMode = "auto" | "off";

/** 合法取值（CLI 用法文案与测试共用）。 */
export const REPLY_STYLE_VALUES: readonly ReplyStyle[] = ["concise"];
export const DELEGATION_VALUES: readonly DelegationMode[] = ["auto", "off"];

export function wechatSettingsPath(dir: string = DATA_DIR): string {
  return path.join(dir, "wechat-settings.json");
}

export function defaultWechatSettings(): WechatSettings {
  // 聊天记录默认开启：7 天 / 250MB（与设置页默认一致，且老账号升级后也能直接看到记录）。
  return {
    version: 1,
    replyStyle: null,
    delegation: "auto",
    history: normalizeRetention({}),
    memory: { ...DEFAULT_MEMORY_SETTINGS },
  };
}

/**
 * 规范化 `history` 字段：非法值不报错也不写回文件，只在本次读取里退回默认并产生一条 problem。
 * 为什么允许 `days=0`：0 表示「永久保留」，与「没填」必须区分——没填用默认 7 天。
 */
export function normalizeHistory(raw: unknown): {
  value: RetentionOptions;
  problem?: string;
} {
  if (raw === undefined || raw === null) return { value: normalizeRetention({}) };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      value: normalizeRetention({}),
      problem: "history 不是对象，已按默认（保留 7 天 / 250MB）处理",
    };
  }
  const rec = raw as Record<string, unknown>;
  const problems: string[] = [];
  // 非布尔就当成「没填」：normalizeRetention 只认严格的 true，
  // 直接强转会把 "no"/1 静默当成关闭，和提示的「按开启处理」对不上。
  if (rec.enabled !== undefined && typeof rec.enabled !== "boolean")
    problems.push("history.enabled 不是布尔值，已按开启处理");
  const enabled = typeof rec.enabled === "boolean" ? rec.enabled : undefined;
  if (rec.days !== undefined) {
    const days = Number(rec.days);
    if (!RETENTION_DAY_OPTIONS.includes(days as never))
      problems.push(
        `history.days 取值无效（只支持 ${RETENTION_DAY_OPTIONS.join("/")}，0=永久），已按 7 天处理`,
      );
  }
  if (rec.maxBytes !== undefined) {
    const max = Number(rec.maxBytes);
    if (!Number.isFinite(max) || max < 0)
      problems.push("history.maxBytes 不是合法字节数，已按 250MB 处理");
  }
  const value = normalizeRetention({
    enabled,
    days: rec.days as number,
    maxBytes: rec.maxBytes as number,
  });
  return problems.length ? { value, problem: problems.join("；") } : { value };
}

/**
 * 规范化 `memory` 字段：逐项回落默认并汇总 problem；未知键忽略（不删除文件里的手写内容）。
 * 所有开关默认开启，缺字段与老设置文件都保持默认。
 */
export function normalizeMemory(raw: unknown): {
  value: MemorySettings;
  problem?: string;
} {
  const fallback = (): MemorySettings => ({ ...DEFAULT_MEMORY_SETTINGS });
  if (raw === undefined || raw === null) return { value: fallback() };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { value: fallback(), problem: "memory 不是对象，已按默认配置处理" };
  }
  const rec = raw as Record<string, unknown>;
  const problems: string[] = [];
  const value = fallback();
  const bool = (
    key: "enabled" | "dailyEnabled" | "weeklyEnabled" | "weeklyNotify",
    label: string,
  ): void => {
    if (rec[key] === undefined) return;
    if (typeof rec[key] === "boolean") value[key] = rec[key];
    else
      problems.push(
        `memory.${key} 不是布尔值，${label}已按默认 ${value[key] ? "开启" : "关闭"} 处理`,
      );
  };
  bool("enabled", "总开关");
  bool("dailyEnabled", "每日整理");
  bool("weeklyEnabled", "每周复盘");
  bool("weeklyNotify", "每周复盘通知");
  const time = (key: "dailyTime" | "weeklyTime", label: string): void => {
    if (rec[key] === undefined) return;
    const s = typeof rec[key] === "string" ? rec[key].trim() : "";
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s);
    if (m) value[key] = `${m[1].padStart(2, "0")}:${m[2]}`;
    else problems.push(`memory.${key} 需要 HH:MM（${label}），已按 ${value[key]} 处理`);
  };
  time("dailyTime", "每日整理时间");
  time("weeklyTime", "每周复盘时间");
  const intValue = (v: unknown): number | undefined => {
    if (typeof v === "number" && Number.isInteger(v)) return v;
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
    return undefined;
  };
  if (rec.weeklyDay !== undefined) {
    const n = intValue(rec.weeklyDay);
    if (n !== undefined && n >= 0 && n <= 6) value.weeklyDay = n;
    else problems.push("memory.weeklyDay 只支持 0-6 的整数（0=周日），已按 0 处理");
  }
  // 兼容旧字段名 retentionDays（含义相同）；新配置统一写 archivedRetentionDays。
  const rawArchivedRetention = rec.archivedRetentionDays ?? rec.retentionDays;
  if (rawArchivedRetention !== undefined) {
    const n = intValue(rawArchivedRetention);
    if (n !== undefined && n >= 0 && n <= 3650) value.archivedRetentionDays = n;
    else problems.push("memory.archivedRetentionDays 只支持 0-3650 的整数（0=永久），已按 0 处理");
  }
  if (rec.agent !== undefined) {
    if (rec.agent === null) value.agent = null;
    else if (typeof rec.agent === "string") {
      const name = rec.agent.trim();
      if (!name) value.agent = null;
      else if (name.length <= 64) value.agent = name;
      else problems.push("memory.agent 名称过长（最多 64 字符），已按默认 worker 处理");
    } else problems.push("memory.agent 需要 agent 名称字符串或 null，已按默认 worker 处理");
  }
  return problems.length ? { value, problem: problems.join("；") } : { value };
}

/**
 * 规范化 `replyStyle`：`null` / 空串 / `off` / `none` / `default` 都表示关闭；`concise` 表示精简。
 * 无法识别的值返回 `undefined`——调用方据此告警并按关闭处理，不要静默归到某一档。
 */
export function normalizeReplyStyle(raw: unknown): ReplyStyle | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "off" || v === "none" || v === "default") return null;
  if (v === "concise") return "concise";
  return undefined;
}

/** 规范化 `delegation`：缺省/auto/on → auto；off/manual → off；其余 undefined。 */
export function normalizeDelegation(raw: unknown): DelegationMode | undefined {
  if (raw === null || raw === undefined) return "auto";
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "auto" || v === "on") return "auto";
  if (v === "off" || v === "manual") return "off";
  return undefined;
}

/** 每轮注入给大脑的提示；关闭时返回空串（调用方用 `filter(Boolean)` 拼 prompt 即可）。 */
export function replyStyleHint(style: ReplyStyle | null): string {
  if (style !== "concise") return "";
  return "（微信回复风格：精简。先给结论，不复述我的问题、不罗列中间过程，默认不超过 3 段；内容确实较长时先给摘要并问我是否展开。只影响措辞，不改变任务本身。）";
}

/** 读设置；缺文件/坏文件都回落默认（不注入），损坏只影响本次读取，不覆盖用户文件。 */
export function readWechatSettings(dir: string = DATA_DIR): {
  settings: WechatSettings;
  problem?: string;
} {
  let raw: unknown;
  const file = wechatSettingsPath(dir);
  if (!fs.existsSync(file)) return { settings: defaultWechatSettings() };
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return {
      settings: defaultWechatSettings(),
      problem: "wechat-settings.json 不是有效 JSON，已按「不注入回复风格」处理",
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      settings: defaultWechatSettings(),
      problem: "wechat-settings.json 不是对象，已按「不注入回复风格」处理",
    };
  }
  const rec = raw as Record<string, unknown>;
  const style = normalizeReplyStyle(rec.replyStyle);
  const delegation = normalizeDelegation(rec.delegation);
  const history = normalizeHistory(rec.history);
  const memory = normalizeMemory(rec.memory);
  const problems: string[] = [];
  if (history.problem) problems.push(history.problem);
  if (memory.problem) problems.push(memory.problem);
  if (style === undefined)
    problems.push(
      `replyStyle 取值无效（只支持 ${REPLY_STYLE_VALUES.join(" / ")} 或 off/null），已按「不注入回复风格」处理`,
    );
  if (delegation === undefined)
    problems.push(`delegation 取值无效（只支持 ${DELEGATION_VALUES.join(" / ")}），已按 auto 处理`);
  return {
    settings: {
      version: 1,
      replyStyle: style === undefined ? null : style,
      delegation: delegation === undefined ? "auto" : delegation,
      history: history.value,
      memory: memory.value,
    },
    ...(problems.length ? { problem: `wechat-settings.json 的 ${problems.join("；")}` } : {}),
  };
}

export function saveWechatSettings(settings: WechatSettings, dir: string = DATA_DIR): void {
  // 只覆盖已知字段，保留未来版本/用户手写的其它键，避免一次 CLI 保存把文件截断。
  let base: Record<string, unknown> = {};
  const target = wechatSettingsPath(dir);
  let text: string | undefined;
  try {
    text = fs.readFileSync(target, "utf-8");
  } catch (e) {
    // 不存在＝首次写入；其它错误（权限/磁盘）必须报，不能当成空文件直接覆盖。
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error(`读不了 ${target}：${(e as Error).message}，未做任何修改。`);
  }
  if (text !== undefined) {
    try {
      const raw: unknown = JSON.parse(text);
      if (raw && typeof raw === "object" && !Array.isArray(raw))
        base = raw as Record<string, unknown>;
    } catch {
      // 文件坏了就拒绝写：用读到的默认值整份覆盖，会把用户其它设置一起抹掉。
      throw new Error(`${target} 不是合法 JSON，未覆盖；修好后再保存。`);
    }
  }
  writeJsonAtomic(target, { ...base, ...settings });
}

/** 新账号骨架：文件不存在才创建空设置，已存在绝不覆盖用户的选择。 */
export function ensureWechatSettings(dir: string = DATA_DIR): void {
  if (!fs.existsSync(wechatSettingsPath(dir)))
    writeJsonAtomic(wechatSettingsPath(dir), defaultWechatSettings());
}
