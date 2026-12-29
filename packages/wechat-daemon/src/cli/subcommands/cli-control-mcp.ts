import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import {
  controlConfigStatus,
  installControlConfig,
  removeControlConfig,
  type ControlConfigInstallResult,
} from "../../control-mcp/config-install.js";
import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";
import { CONTROL_HUB_GUIDE } from "../../control-mcp/shared/instructions.js";
import { readControlRuntimeFile } from "../../control-mcp/shared/runtime.js";
import {
  controlHubStatus,
  ensureControlHub,
  restartControlHub,
  runControlHub,
  stopControlHub,
} from "../../control-mcp/hub/manager.js";
import { readHubRuntime } from "../../control-mcp/hub/state.js";
import { pickKey } from "../cli-context.js";
import { resolveCliEntryPath } from "../../shared/cli-entry.js";
import { stableExecPath } from "../../shared/launcher-env.js";

const USAGE = `用法: wemind control-mcp <print-config|proxy|instructions|install|remove|status|hub> [...]

  print-config [--http|--stdio] [--key <key|label>]
      打印客户端配置：省略 --key 输出多账号 hub 固定入口；带 --key 输出该账号钉死配置
  proxy [--key <key|label>] [--source brain|worker|external]
      启动 stdio 代理：省略 --key 为多账号工具面；带 --key 只连指定账号（供 MCP 客户端启动）
  instructions
      打印给 Agent 看的使用/配置说明（多账号 hub 版）
  install --agent <name> [--key <key|label>] [--dry-run] [--json]
      写 wemind_control 配置：省略 --key 写 hub HTTP 配置；带 --key 写钉死该账号的 stdio 配置
  remove --agent <name> [--key <key|label>] [--json]
      从 config 型 Agent 的真实 MCP 配置里移除 wemind_control
  status --agent <name> [--key <key|label>] [--json]
      查看 wemind_control 是否已写入该 Agent 的配置（过期会标出）
  hub start|stop|status|restart [--json]
      管理全局控制 MCP hub（默认固定入口 http://127.0.0.1:8777/mcp）

  --key  指定账号；省略用默认账号（可写 key 或 label）`;

export type ControlTransport = "http" | "stdio";

export type ControlRenderOptions = {
  nodePath?: string;
  cliEntry?: string;
  /** stdio 配置要显式带上账号，否则 MCP 客户端启动 proxy 时会退回默认账号。 */
  accountKey?: string;
  /** 自定义数据目录/固定 runtime 路径必须随配置带过去，客户端不会继承当前 shell 的环境。 */
  env?: Record<string, string>;
};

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
    const proxyArgs = [
      "control-mcp",
      "proxy",
      ...(opts.accountKey ? ["--key", opts.accountKey] : []),
    ];
    const server: Record<string, unknown> = runnable
      ? {
          command: nodePath,
          args: [stableExecPath(path.resolve(cliEntry)), ...proxyArgs],
        }
      : { command: "wemind", args: proxyArgs };
    if (opts.env && Object.keys(opts.env).length) server.env = opts.env;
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
  if (!runtime) throw new Error("HTTP 配置需要 daemon 正在运行；stdio 配置不需要。");
  const server: Record<string, unknown> = {
    type: "http",
    url: runtime.url,
  };
  if (runtime.auth) server.headers = { Authorization: `Bearer ${runtime.token}` };
  return JSON.stringify({ mcpServers: { wemind_control: server } }, null, 2);
}

/** 数据目录优先级与 runtime 发现一致：显式目录最高，其次才是 `--key`/账号目录。 */
export function controlDataDir(
  key?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = env.WECHAT_DATA_DIR?.trim();
  if (explicit) return explicit;
  return key ? accountDir(key) : undefined;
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
  lines.push(`账号：${result.key}`);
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

function parseInstallArgs(rest: string[]): {
  agent: string | undefined;
  key: string | undefined;
  dryRun: boolean;
  json: boolean;
} {
  let agent: string | undefined;
  let key: string | undefined;
  let dryRun = false;
  let json = false;
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--agent") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--agent 缺少参数值");
      agent = value;
    } else if (arg === "--key") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--key 缺少参数值");
      key = value;
    } else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  return { agent, key, dryRun, json };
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
    let keySel: string | undefined;
    let source: "brain" | "worker" | "external" = "external";
    while (rest.length) {
      const arg = rest.shift()!;
      if (arg === "--key") {
        const value = rest.shift();
        if (!value || value.startsWith("--")) throw new Error("--key 缺少参数值");
        keySel = value;
      } else if (arg === "--source") {
        const value = rest.shift();
        if (value !== "brain" && value !== "worker" && value !== "external")
          throw new Error("--source 只支持 brain、worker 或 external");
        source = value;
      } else
        throw new Error(`未知参数：${arg}
${USAGE}`);
    }
    // 角色由启动方注入，不能被存量配置里写死的 --source 覆盖：worker 进程里
    // 可能继承 brain 的 MCP 条目，若仍按 --source brain 连接就会拿到派发/结束权限。
    source = resolveProxySource(source);
    const pinned = Boolean(
      keySel ||
      process.env.WECHAT_ACCOUNT?.trim() ||
      process.env.WECHAT_DATA_DIR?.trim() ||
      process.env.WEMIND_CONTROL_RUNTIME?.trim(),
    );
    if (!pinned) {
      const { runHubProxy } = await import("../../control-mcp/client/hub-proxy.js");
      await runHubProxy();
      return "";
    }
    const key = keySel ? pickKey(keySel) : undefined;
    const { runControlProxy } = await import("../../control-mcp/client/proxy.js");
    await runControlProxy(controlDataDir(key), source);
    return "";
  }
  if (sub === "install") {
    const opts = parseInstallArgs(rest);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = installControlConfig(opts.agent, {
      key: opts.key,
      dryRun: opts.dryRun,
    });
    if (opts.json) return JSON.stringify(result, null, 2);
    return renderInstallResult(result);
  }
  if (sub === "remove") {
    const opts = parseInstallArgs(rest);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = removeControlConfig(opts.agent, opts.key);
    if (opts.json) return JSON.stringify(result, null, 2);
    return result.changed
      ? `已移除：${result.file}\n备份：${result.backup ?? "（无）"}`
      : `未发现 ${result.entry.name}：${result.file}`;
  }
  if (sub === "status") {
    const opts = parseInstallArgs(rest);
    if (!opts.agent) throw new Error(`缺少 --agent\n${USAGE}`);
    const result = controlConfigStatus(opts.agent, opts.key);
    if (opts.json) return JSON.stringify(result, null, 2);
    return renderControlStatus(result);
  }
  if (sub !== "print-config") throw new Error(`未知子命令：${sub}\n${USAGE}`);

  let transport: ControlTransport = "http";
  let keySel: string | undefined;
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--http") transport = "http";
    else if (arg === "--stdio") transport = "stdio";
    else if (arg === "--key") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--key 缺少参数值");
      keySel = value;
    } else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }

  if (transport === "stdio") {
    const accountKey = keySel ? pickKey(keySel) : process.env.WECHAT_ACCOUNT?.trim() || undefined;
    return renderControlConfig(null, transport, {
      accountKey,
      env: controlProxyEnv(),
    });
  }

  const { proxyRuntimePath, probeControlRuntime } =
    await import("../../control-mcp/client/proxy-backend.js");
  if (!keySel) {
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
    return renderControlConfig(runtime, transport);
  }
  const key = pickKey(keySel);
  const file = proxyRuntimePath(controlDataDir(key), process.env);
  const runtime = readControlRuntimeFile(file);
  if (!runtime) {
    const who = key ?? (path.basename(path.dirname(file)) || file);
    throw new Error(
      `账号 ${who} 的控制 MCP 没在运行：先 wemind start ${who}，并确认没有设 WEMIND_CONTROL_MCP=0。`,
    );
  }
  if (!(await probeControlRuntime(runtime))) {
    const who = key ?? (path.basename(path.dirname(file)) || file);
    throw new Error(
      `账号 ${who} 的 control-mcp.json 还在，但 daemon 已不响应（可能已退出）。先 wemind start ${who}；不要使用这个旧 token。`,
    );
  }
  return renderControlConfig(runtime, transport);
}

export function controlProxyEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  const home = source.WEMIND_HOME?.trim();
  if (home) env.WEMIND_HOME = home;
  const dataDir = source.WECHAT_DATA_DIR?.trim();
  if (dataDir) env.WECHAT_DATA_DIR = dataDir;
  const runtime = source.WEMIND_CONTROL_RUNTIME?.trim();
  if (runtime) env.WEMIND_CONTROL_RUNTIME = runtime;
  return Object.keys(env).length ? env : undefined;
}

/** 角色以启动方注入的环境为准；`--source` 只是没有环境时的兜底。 */
export function resolveProxySource(
  flagSource: "brain" | "worker" | "external",
  env: NodeJS.ProcessEnv = process.env,
): "brain" | "worker" | "external" {
  const role = env.WEMIND_CONTROL_ROLE?.trim().toLowerCase();
  return role === "brain" || role === "worker" || role === "external" ? role : flagSource;
}
