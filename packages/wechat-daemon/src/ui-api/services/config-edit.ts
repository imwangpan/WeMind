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

function text(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  return value.trim();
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

  const before = getConfigSummary(dataDir);
  const hasBrain = "agent" in patch || "model" in patch || "workerAgent" in patch;
  if (hasBrain) {
    const current = loadBrainConfig(dataDir);
    const agent = text(patch.agent) ?? current?.agent;
    if (!agent) bad("设置模型或 worker 前，先指定 agent。");
    if (!AGENT_RE.test(agent)) bad("agent 只能包含字母、数字、点、下划线、短横线。");
    if (agent !== "auto" && !findAgentDefinition(agent)) bad(`没有找到 agent「${agent}」。`);
    const model = text(patch.model);
    if (model !== undefined && model !== null && model !== "" && !MODEL_RE.test(model)) {
      bad("model 不能包含空格。");
    }
    const worker = text(patch.workerAgent);
    if (worker !== undefined && worker !== null && worker !== "" && !AGENT_RE.test(worker)) {
      bad("workerAgent 只能包含字母、数字、点、下划线、短横线。");
    }
    if (worker && worker !== "auto" && !findAgentDefinition(worker)) {
      bad(`没有找到 worker agent「${worker}」。`);
    }

    const next: BrainConfig = mergeBrainConfig(current, {
      agent,
      ...(model ? { model } : {}),
      ...(worker ? { worker: { agent: worker } } : {}),
    });
    if ("model" in patch && !model) {
      delete next.model;
      if (next.presets?.[agent]) {
        delete next.presets[agent].model;
        if (!Object.keys(next.presets[agent]).length) delete next.presets[agent];
      }
    }
    if ("workerAgent" in patch && !worker) delete next.worker;
    if (next.presets && !Object.keys(next.presets).length) delete next.presets;
    saveBrainConfig(next, dataDir);
  }

  if ("replyStyle" in patch) {
    const style = normalizeReplyStyle(patch.replyStyle);
    if (style === undefined) bad("replyStyle 只支持 concise 或关闭。");
    saveWechatSettings({ ...readWechatSettings(dataDir).settings, replyStyle: style }, dataDir);
  }
  if ("delegation" in patch) {
    const delegation = normalizeDelegation(patch.delegation);
    if (!delegation) bad("delegation 只支持 auto 或 off。");
    saveWechatSettings({ ...readWechatSettings(dataDir).settings, delegation }, dataDir);
  }
  if ("homeMode" in patch) {
    const mode = normalizeHomeMode(patch.homeMode);
    if (!mode) bad("homeMode 只支持 direct 或 managed。");
    writeHomeMode(mode, dataDir);
  }

  const config = getConfigSummary(dataDir);
  return {
    config,
    restartRequired: !sameBrain(before.brain, config.brain) || before.homeMode !== config.homeMode,
  };
}
