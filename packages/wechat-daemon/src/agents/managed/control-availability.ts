import fs from "node:fs";

import type { ResolvedAgent } from "../brain-agents.js";
import type { AgentRuntime } from "../config/runtime.js";
import { mcpAdapterForFile, mcpConfigPath } from "./mcp-adapters.js";
import { normalizeMcpName } from "./agent-mcp.js";
import { controlBrainEnabled, controlWorkerEnabled } from "./mcp-brain.js";

export type ControlToolsAvailability = {
  role: "brain" | "worker";
  available: boolean;
  via: "acp" | "config-managed" | "config-installed" | "none";
  reason:
    | "disabled"
    | "acp-session"
    | "managed-config"
    | "direct-config-entry"
    | "direct-config-missing"
    | "unknown-agent";
};

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 配置里是否存在启用的 wemind_control 条目。 */
function controlEntryEnabled(servers: Record<string, unknown>): boolean {
  for (const [name, def] of Object.entries(servers)) {
    if (normalizeMcpName(name) !== "wemind_control") continue;
    if (isObject(def) && def.disabled === true) continue;
    return true;
  }
  return false;
}

function readControlEntry(file: string, ag: ResolvedAgent): boolean {
  try {
    if (!fs.existsSync(file)) return false;
    const servers = mcpAdapterForFile(ag, file).readCatalog(file);
    return controlEntryEnabled(servers);
  } catch {
    return false;
  }
}

/**
 * 静态判断某个 Agent 的当前会话是否应能拿到 wemind_control 工具。
 * 只看出「我们有没有把条目投递出去」；Agent 实际是否加载仍需真机验证。
 */
export function controlToolsAvailability(
  role: "brain" | "worker",
  ag: ResolvedAgent,
  rt: AgentRuntime,
  _dir?: string,
): ControlToolsAvailability {
  const enabled = role === "brain" ? controlBrainEnabled() : controlWorkerEnabled();
  if (!enabled) return { role, available: false, via: "none", reason: "disabled" };
  if (ag.acpMcpServers === true) {
    return { role, available: true, via: "acp", reason: "acp-session" };
  }
  if (ag.mcpDelivery === "config" && rt.mode === "managed") {
    const file = mcpConfigPath(ag, rt.configDir);
    return readControlEntry(file, ag)
      ? { role, available: true, via: "config-managed", reason: "managed-config" }
      : { role, available: false, via: "none", reason: "unknown-agent" };
  }
  if (ag.mcpDelivery === "config" && rt.mode === "direct") {
    // worker 的 direct 会话会经 ACP session 追加 wemind_control（见 workerSessionMcpServers），
    // 不依赖真实配置文件里是否有条目；brain 的 direct 配置型则不会注入，只能看真实配置。
    if (role === "worker") {
      return { role, available: true, via: "acp", reason: "acp-session" };
    }
    const file = mcpConfigPath(ag, rt.configDir);
    return readControlEntry(file, ag)
      ? { role, available: true, via: "config-installed", reason: "direct-config-entry" }
      : { role, available: false, via: "none", reason: "direct-config-missing" };
  }
  return { role, available: false, via: "none", reason: "unknown-agent" };
}

/**
 * 配置型 direct Agent 只能读真实配置文件（通常是固定 HTTP 配置），拿不到进程级角色/账号。
 * 由 WeMind 在首轮系统提示里让它调用账号工具时显式带上 role 和 account；
 * 固定 stdio/交付方式正常的会话不需要这段提示。
 */
export function configDirectControlHint(
  role: "brain" | "worker",
  ag: ResolvedAgent,
  rt: AgentRuntime,
  accountKey: string,
): string | null {
  const availability = controlToolsAvailability(role, ag, rt);
  if (!availability.available) return null;
  if (ag.mcpDelivery !== "config" || rt.mode !== "direct" || ag.acpMcpServers === true) return null;
  return (
    `（控制 MCP 提示：当前是 direct 配置型 ${role}，通过固定 HTTP 配置接入；` +
    `调用 wemind_control 的账号相关工具时请显式传 role: "${role}"、account: "${accountKey}"` +
    `（wemind_account_list 不需要）；不要传其它账号或角色。` +
    `若工具明确报 role/account 是不被接受的参数（例如当前连接已由环境固定身份），只在该次调用去掉这两个参数重试；其它权限或业务错误不要去掉，也不要改传其它账号或角色。此提示只出现一次。）`
  );
}

/** brain 与 worker 共用的媒体回复提示；工具不可达时不出现工具名。 */
export function mediaReplyHint(availability: ControlToolsAvailability, agentName: string): string {
  if (availability.available) {
    return (
      "发送图片/文件/视频：调用 wemind_control 的 wemind_attach_file 工具（source 支持绝对路径、相对路径（按当前工作目录解析）、file:// 和 http(s) URL；kind 可选 auto/image/file/video）。" +
      "工具只暂存，随本次最终回复统一发出。配置型 worker（没有自动任务号时）调用时带上 from_task_id（任务编号见首行「你的任务编号是 #N」）。" +
      "不要用 Markdown 图片/附件链接发送媒体。"
    );
  }
  return (
    "当前会话未接入 WeMind 控制 MCP，无法发送图片/文件/视频。用户要求发送媒体时，请告知用户：\n" +
    `- 配置型 Agent：执行一次 \`wemind control-mcp install --agent ${agentName}\`（managed 模式会自动写副本，无需安装；ACP 投递自动注入）；\n` +
    "- 或者切换到能拿到控制 MCP 的 Agent / 模式。\n" +
    "不要用 Markdown 图片/附件链接假装发送，链接不会作为文件发出。"
  );
}
