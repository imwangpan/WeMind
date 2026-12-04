import { getAgentRegistry } from "../../agents/agent-registry.js";
import { brainConfigPath, loadBrainConfig } from "../../agents/brain-config.js";
import { homeModePath, readHomeMode } from "../../agents/config/home-mode.js";
import { readWechatSettings, wechatSettingsPath } from "../../agents/config/wechat-settings.js";
import { readControlRuntime } from "../../control-mcp/shared/runtime.js";
import type { UiConfigSummary } from "../types.js";

function portOf(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return Number(parsed.port) || null;
  } catch {
    return null;
  }
}

/** 只读配置摘要：不返回 token、密钥、完整 args，避免 UI 变成凭据泄露面。 */
export function getConfigSummary(dataDir: string): UiConfigSummary {
  const brain = loadBrainConfig(dataDir);
  const settings = readWechatSettings(dataDir).settings;
  const control = readControlRuntime(dataDir);
  const agents = Object.keys(getAgentRegistry().definitions).sort();
  return {
    dataDir,
    homeMode: readHomeMode(dataDir),
    agents,
    brain: {
      agent: brain?.agent ?? null,
      model: brain?.model ?? null,
      workerAgent: brain?.worker?.agent ?? brain?.agent ?? null,
      workerModel: brain?.worker?.model ?? null,
    },
    wechat: {
      replyStyle: settings.replyStyle,
      delegation: settings.delegation,
    },
    controlMcp: {
      running: Boolean(control),
      port: portOf(control?.url),
    },
    files: {
      brain: brainConfigPath(dataDir),
      wechat: wechatSettingsPath(dataDir),
      homeMode: homeModePath(dataDir),
    },
  };
}
