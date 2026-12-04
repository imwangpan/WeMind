import { findAgentDefinition } from "../../agents/agent-registry.js";
import {
  loadBrainConfig,
  mergeBrainConfig,
  saveBrainConfig,
  type BrainConfig,
} from "../../agents/brain-config.js";
import {
  normalizeDelegation,
  normalizeReplyStyle,
  readWechatSettings,
  saveWechatSettings,
} from "../../agents/config/wechat-settings.js";
import { normalizeHomeMode, writeHomeMode } from "../../agents/config/home-mode.js";
import { UiApiError } from "../errors.js";
import type { UiConfigPatch, UiConfigUpdate } from "../types.js";
import { getConfigSummary } from "./config.js";

const AGENT_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const MODEL_RE = /^[^\s]+$/;
const FIELDS = new Set(["agent", "model", "workerAgent", "replyStyle", "delegation", "homeMode"]);

function bad(message: string): never {
  throw new UiApiError(400, "INVALID_CONFIG", message);
}

function sameBrain(
  a: UiConfigUpdate["config"]["brain"],
  b: UiConfigUpdate["config"]["brain"],
): boolean {
  return a.agent === b.agent && a.model === b.model && a.workerAgent === b.workerAgent;
}

/** 只改白名单里的结构化字段；不接收原始 JSON，避免把配置写坏。 */
export function updateConfig(dataDir: string, raw: unknown): UiConfigUpdate {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad("配置必须是对象。");
  const patch = raw as UiConfigPatch;
  for (const key of Object.keys(patch)) if (!FIELDS.has(key)) bad(`不支持的配置项：${key}`);

  // 先全部校验，再落盘：合法 brain + 非法 replyStyle 不能只写一半。
  const before = getConfigSummary(dataDir);
  const current = loadBrainConfig(dataDir);
  const hasAgent = "agent" in patch;
  const hasModel = "model" in patch;
  const hasWorker = "workerAgent" in patch;
  let agent: string | null | undefined;
  let model: string | null | undefined;
  let worker: string | null | undefined;
  if (hasAgent) {
    agent = strictText(patch.agent, "agent");
    if (!agent) bad("agent 不能为空。");
    if (!AGENT_RE.test(agent)) bad("agent 只能包含字母、数字、点、下划线、短横线。");
    if (agent !== "auto" && !findAgentDefinition(agent)) bad(`没有找到 agent「${agent}」。`);
  }
  if (hasModel) {
    model = strictText(patch.model, "model");
    if (model && !MODEL_RE.test(model)) bad("model 不能包含空格。");
  }
  if (hasWorker) {
    worker = strictText(patch.workerAgent, "workerAgent");
    if (worker && !AGENT_RE.test(worker)) {
      bad("workerAgent 只能包含字母、数字、点、下划线、短横线。");
    }
    if (worker && worker !== "auto" && !findAgentDefinition(worker)) {
      bad(`没有找到 worker agent「${worker}」。`);
    }
  }
  const style = "replyStyle" in patch ? normalizeReplyStyle(patch.replyStyle) : undefined;
  if ("replyStyle" in patch && style === undefined) bad("replyStyle 只支持 concise 或关闭。");
  const delegation = "delegation" in patch ? normalizeDelegation(patch.delegation) : undefined;
  if ("delegation" in patch && !delegation) bad("delegation 只支持 auto 或 off。");
  const homeMode = "homeMode" in patch ? normalizeHomeMode(patch.homeMode) : undefined;
  if ("homeMode" in patch && !homeMode) bad("homeMode 只支持 direct 或 managed。");

  if (hasAgent || hasModel || hasWorker) {
    const nextAgent = agent ?? current?.agent;
    if (!nextAgent) bad("设置模型或 worker 前，先指定 agent。");
    const next: BrainConfig = mergeBrainConfig(current, {
      agent: nextAgent,
      ...(model ? { model } : {}),
      ...(worker ? { worker: { agent: worker } } : {}),
    });
    if (hasModel && !model) {
      delete next.model;
      if (next.presets?.[nextAgent]) {
        delete next.presets[nextAgent].model;
        if (!Object.keys(next.presets[nextAgent]).length) delete next.presets[nextAgent];
      }
    }
    if (hasWorker && !worker) delete next.worker;
    if (next.presets && !Object.keys(next.presets).length) delete next.presets;
    saveBrainConfig(next, dataDir);
  }

  if (style !== undefined) {
    saveWechatSettings({ ...readWechatSettings(dataDir).settings, replyStyle: style }, dataDir);
  }
  if (delegation) {
    saveWechatSettings({ ...readWechatSettings(dataDir).settings, delegation }, dataDir);
  }
  if (homeMode) writeHomeMode(homeMode, dataDir);

  const config = getConfigSummary(dataDir);
  return {
    config,
    restartRequired: !sameBrain(before.brain, config.brain) || before.homeMode !== config.homeMode,
  };
}

function strictText(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") bad(`${field} 必须是字符串或 null。`);
  return value.trim();
}
