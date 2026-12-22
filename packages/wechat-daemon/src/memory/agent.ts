/**
 * 后台记忆任务调用 ACP Agent：不进入任务列表、不发微信、不阻塞聊天主循环。
 * 复用 `checkAgent(..., { deep: true })`：它已经处理好临时 home、凭据/设置副本、剥掉 MCP、超时与清理。
 * 每批只传纯文本 prompt，要求 Agent 只返回 JSON；解析与校验在 ops.ts / service.ts 做，不信任模型输出。
 */

import { createLogger } from "@wemind/wechat-ilink-core";

import {
  agentProblem,
  resolveAgentByName,
  resolveAgentFor,
  type ResolvedAgent,
} from "../agents/brain-agents.js";
import { loadBrainConfig, type BrainConfig } from "../agents/brain-config.js";
import { readWechatSettings } from "../agents/config/wechat-settings.js";
import { checkAgent } from "../acp/brain-check.js";

const log = createLogger("wechat-daemon/memory-agent");

/** 选择后台记忆 Agent：显式覆盖不可用时记录告警并回退默认 worker（再回落大脑）。 */
export function chooseMemoryAgent(
  override: string | null,
  cfg: BrainConfig | null,
  accountDir: string,
  resolveByName: typeof resolveAgentByName = resolveAgentByName,
  resolveFor: typeof resolveAgentFor = resolveAgentFor,
  problem: typeof agentProblem = agentProblem,
): { agent: ResolvedAgent; warning?: string } {
  if (!override) return { agent: resolveFor(cfg, "worker", accountDir) };
  const preferred = resolveByName(override, cfg, accountDir);
  const why = problem(preferred);
  if (!why) return { agent: preferred };
  return {
    agent: resolveFor(cfg, "worker", accountDir),
    warning: `memory.agent=${override} 不可用：${why}，已回退默认后台 Agent`,
  };
}

export type MemoryAgentRun = {
  ok: boolean;
  reply?: string;
  detail: string;
  agent: string;
  model?: string;
  ms: number;
};

export async function runMemoryAgent(
  accountDir: string,
  prompt: string,
  timeoutMs = 10 * 60 * 1000,
): Promise<MemoryAgentRun> {
  const cfg = loadBrainConfig(accountDir);
  const override = readWechatSettings(accountDir).settings.memory.agent;
  // 显式 memory.agent 优先；不可用时回退默认 worker（未配 worker 时回落顶层大脑）。
  const { agent: ag, warning } = chooseMemoryAgent(override, cfg, accountDir);
  if (warning) log.warn(warning);
  const problem = agentProblem(ag);
  if (problem) {
    return {
      ok: false,
      detail: warning
        ? `后台记忆 Agent 不可用：${warning}；默认后台 Agent 也不可用：${problem}`
        : `后台记忆 Agent 不可用：${problem}`,
      agent: ag.name,
      ...(ag.model ? { model: ag.model } : {}),
      ms: 0,
    };
  }
  const r = await checkAgent(ag, timeoutMs, { deep: true, prompt, dir: accountDir });
  return {
    ok: r.ok,
    ...(r.reply ? { reply: r.reply } : {}),
    detail: r.detail,
    agent: ag.name,
    ...(ag.model ? { model: ag.model } : {}),
    ms: r.ms,
  };
}
