import path from "node:path";

import {
  controlConfigStatus,
  installControlConfig,
  removeControlConfig,
  type ControlConfigInstallResult,
} from "../../control-mcp/config-install.js";
import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";
import { CONTROL_HUB_GUIDE } from "../../control-mcp/shared/instructions.js";
import {
  controlHubStatus,
  ensureControlHub,
  restartControlHub,
  runControlHub,
  stopControlHub,
} from "../../control-mcp/hub/manager.js";
import { readHubRuntime } from "../../control-mcp/hub/state.js";
import { resolveAgentByName } from "../../agents/brain-agents.js";
import { resolveCliEntryPath } from "../../shared/cli-entry.js";
import { stableExecPath } from "../../shared/launcher-env.js";

const USAGE = `用法: wemind control-mcp <print-config|proxy|instructions|install|remove|status|hub> [...]

  print-config [--http|--stdio] [--agent <name>]
      打印客户端配置：HTTP 固定入口（默认；可带 --agent 按其 MCP 类型输出）或固定 stdio 代理命令
  proxy
      启动 stdio 代理；外部客户端用工具参数 account 选账号，WeMind 内部 brain/worker 由环境变量固定账号与角色
  instructions
      打印给 Agent 看的使用/配置说明（多账号 hub 版）
  install --agent <name> [--dry-run] [--json]
      写 wemind_control 固定 HTTP 配置
  remove --agent <name> [--json]
      从 config 型 Agent 的真实 MCP 配置里移除 wemind_control
  status --agent <name> [--json]
      查看 wemind_control 是否已写入该 Agent 的配置（过期会标出）
  hub start|stop|status|restart [--json]
      管理全局控制 MCP hub（默认固定入口 http://127.0.0.1:8777/mcp）`;

const LEGACY_HINT =
  "旧版 --key/--source 配置已不再支持：请重新运行 wemind control-mcp install --agent <名字> 更新配置，或按文档使用固定命令 wemind control-mcp proxy。";

export type ControlTransport = "http" | "stdio";

export type ControlRenderOptions = {
  nodePath?: string;
  cliEntry?: string;
  httpType?: string;
};

function rejectLegacyArg(arg: string): void {
  if (
    arg === "--key" ||
    arg === "--source" ||
    arg.startsWith("--key=") ||
    arg.startsWith("--source=")
  ) {
    throw new Error(LEGACY_HINT);
  }
}

/**
 * 只做纯格式化，方便测试与以后加 TOML 等格式。
 * HTTP 的 headers 只在 daemon 开启 Bearer 时出现；`WEMIND_CONTROL_AUTH=0` 时省略。
 */
export function renderControlConfig(
  runtime: ControlRuntime | null,
  transport: ControlTransport,
  opts: ControlRenderOptions = {},
): string {
  if (transport === "stdio") {
    const nodePath = stableExecPath(opts.nodePath ?? process.execPath);
    const cliEntry = resolveCliEntryPath(opts.cliEntry ?? process.argv[1]);
    const runnable = cliEntry && /\.[cm]?js$/i.test(cliEntry);
    const proxyArgs = ["control-mcp", "proxy"];
    const server: Record<string, unknown> = runnable
      ? {
          command: nodePath,
          args: [stableExecPath(path.resolve(cliEntry)), ...proxyArgs],
        }
      : { command: "wemind", args: proxyArgs };
    return JSON.stringify(
      {
        mcpServers: {
          wemind_control: server,
        },
      },
      null,
      2,
    );
  }
  if (!runtime) throw new Error("HTTP 配置需要控制 MCP hub 正在运行；stdio 配置不需要。");
  const server: Record<string, unknown> = {
    type: opts.httpType || "http",
    url: runtime.url,
  };
  if (runtime.auth) server.headers = { Authorization: `Bearer ${runtime.token}` };
  return JSON.stringify({ mcpServers: { wemind_control: server } }, null, 2);
}

export function renderControlStatus(result: ControlConfigInstallResult): string {
  if (!result.installed) return `未安装：${result.file}`;
  if (result.changed) {
    return `已安装但已过期：${result.file}\n条目：${result.entry.name}\n提示：重新运行 wemind control-mcp install --agent <名字> 更新配置。`;
  }
  const target = result.entry.definition.url
    ? `地址：${result.entry.definition.url}`
    : `命令：${result.entry.definition.command} ${(result.entry.definition.args ?? []).join(" ")}`;
  return `已安装：${result.file}\n条目：${result.entry.name}\n${target}`;
}

function renderInstallResult(result: ControlConfigInstallResult): string {
  const lines: string[] = [];
  const state = result.changed ? (result.dryRun ? "将写入" : "已写入") : "已是最新";
  lines.push(`${result.dryRun ? "[dry-run] " : ""}${state}：${result.file}`);
  lines.push(`Agent：${result.agent}`);
  lines.push(`条目：${result.entry.name}`);
  const definition = result.entry.definition;
  if (definition.url) {
    lines.push(`地址：${definition.url}`);
  } else {
    lines.push(`命令：${definition.command} ${(definition.args ?? []).join(" ")}`);
  }
  if (result.backup) lines.push(`备份：${result.backup}`);
  return lines.join("\n");
}

function parseAgentArgs(
  rest: string[],
  allowDryRun: boolean,
): {
  agent: string | undefined;
  dryRun: boolean;
  json: boolean;
} {
  let agent: string | undefined;
  let dryRun = false;
  let json = false;
  while (rest.length) {
    const arg = rest.shift()!;
    rejectLegacyArg(arg);
    if (arg === "--agent") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--agent 缺少参数值");
      agent = value;
    } else if (arg === "--dry-run" && allowDryRun) dryRun = true;
    else if (arg === "--json") json = true;
    else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  return { agent, dryRun, json };
}

export async function cmdControlMcp(rest: string[]): Promise<string> {
  const sub = (rest.shift() ?? "print-config").toLowerCase();
  if (sub === "help" || sub === "--help" || sub === "-h") return USAGE;
  if (sub === "instructions") {
    if (rest.length) throw new Error(`instructions 不接受参数\n${USAGE}`);
    return CONTROL_HUB_GUIDE;
  }
  if (sub === "hub") {
    const action = (rest.shift() ?? "status").toLowerCase();
    if (action === "run") {
      await runControlHub();
      return "";
    }
    if (action === "start") {
      const r = ensureControlHub();
      if (!r.ok) process.exitCode = 1;
      return r.msg;
    }
    if (action === "stop") {
      const r = stopControlHub();
      if (!r.ok) process.exitCode = 1;
      return r.msg;
    }
    if (action === "restart") {
      const msg = restartControlHub();
      if (!controlHubStatus().running) process.exitCode = 1;
      return msg;
    }
    if (action === "status") {
      const json = rest.includes("--json");
      const status = controlHubStatus();
      if (json) return JSON.stringify(status, null, 2);
      return [
        `控制 MCP hub：${status.running ? "运行中" : "未运行"}`,
        status.url ? `地址：${status.url}` : `端口：${status.port}`,
        status.pid ? `pid：${status.pid}` : "",
        status.version ? `版本：${status.version}` : "",
        `默认账号：${status.defaultAccount ?? "无"}`,
      ]
        .filter(Boolean)
        .join("\n");
    }
    throw new Error(`未知 hub 子命令：${action}\n${USAGE}`);
  }
  if (sub === "proxy") {
    if (rest.length) {
      rejectLegacyArg(rest[0]!);
      throw new Error(`未知参数：${rest[0]}\n${USAGE}`);
    }
    const { runHubProxy } = await import("../../control-mcp/client/hub-proxy.js");
    await runHubProxy();
    return "";
  }
  if (sub === "install") {
    const opts = parseAgentArgs(rest, true);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = installControlConfig(opts.agent, { dryRun: opts.dryRun });
    if (opts.json) return JSON.stringify(result, null, 2);
    return renderInstallResult(result);
  }
  if (sub === "remove") {
    const opts = parseAgentArgs(rest, false);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = removeControlConfig(opts.agent);
    if (opts.json) return JSON.stringify(result, null, 2);
    return result.changed
      ? `已移除：${result.file}\n备份：${result.backup ?? "（无）"}`
      : `未发现 ${result.entry.name}：${result.file}`;
  }
  if (sub === "status") {
    const opts = parseAgentArgs(rest, false);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = controlConfigStatus(opts.agent);
    if (opts.json) return JSON.stringify(result, null, 2);
    return renderControlStatus(result);
  }
  if (sub !== "print-config") throw new Error(`未知子命令：${sub}\n${USAGE}`);

  let transport: ControlTransport = "http";
  let agentName: string | undefined;
  while (rest.length) {
    const arg = rest.shift()!;
    rejectLegacyArg(arg);
    if (arg === "--http") transport = "http";
    else if (arg === "--stdio") transport = "stdio";
    else if (arg === "--agent") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error(`--agent 缺少参数值\n${USAGE}`);
      agentName = value;
    } else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }

  if (transport === "stdio") {
    if (agentName) throw new Error(`--agent 只能和 --http 一起用\n${USAGE}`);
    return renderControlConfig(null, transport);
  }

  let httpType: string | undefined;
  if (agentName) {
    const ag = resolveAgentByName(agentName);
    if (ag.known === false) throw new Error(`未知 Agent：${agentName}`);
    httpType = ag.mcpHttpType;
  }
  const ensured = ensureControlHub();
  if (!ensured.ok) throw new Error(ensured.msg);
  const hub = readHubRuntime();
  if (!hub) throw new Error("控制 MCP hub 还没就绪，无法生成 HTTP 配置。");
  const runtime: ControlRuntime = {
    protocol: 1,
    pid: hub.pid,
    url: hub.url,
    token: hub.token,
    auth: true,
    version: hub.version,
    startedAt: hub.startedAt,
  };
  return renderControlConfig(runtime, transport, { httpType });
}
