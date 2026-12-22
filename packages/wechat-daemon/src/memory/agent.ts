/**
 * 后台记忆任务调用 ACP Agent：不进入任务列表、不发微信、不阻塞聊天主循环。
 * 复用 `checkAgent(..., { deep: true })`：它已经处理好临时 home、凭据/设置副本、剥掉 MCP、超时与清理。
 * 每批只传纯文本 prompt，要求 Agent 只返回 JSON；解析与校验在 ops.ts / service.ts 做，不信任模型输出。
 */

import { agentProblem, resolveAgentFor } from "../agents/brain-agents.js";
import { loadBrainConfig } from "../agents/brain-config.js";
import { checkAgent } from "../acp/brain-check.js";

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
  // 后台整理属于“任务”性质：优先 worker，未配 worker 时 resolveAgentFor 会回落顶层大脑。
  const ag = resolveAgentFor(cfg, "worker", accountDir);
  const problem = agentProblem(ag);
  if (problem) {
    return {
      ok: false,
      detail: `后台记忆 Agent 不可用：${problem}`,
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
