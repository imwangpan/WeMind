import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";
import { CONTROL_MCP_GUIDE } from "../../control-mcp/shared/instructions.js";
import { readControlRuntimeFile } from "../../control-mcp/shared/runtime.js";
import { pickKey } from "../cli-context.js";
import { stableExecPath } from "../../shared/launcher-env.js";

const USAGE = `用法: wemind control-mcp <print-config|proxy|instructions> [...]

  print-config [--http|--stdio] [--key <key|label>]
      打印客户端配置：HTTP 直连带 token；stdio 用 wemind control-mcp proxy
  proxy [--key <key|label>]
      启动 stdio 代理，把客户端请求转给运行中的 daemon（供 MCP 客户端拉起）
  instructions
      打印给 Agent 看的使用/配置说明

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
    const cliEntry = opts.cliEntry ?? process.argv[1];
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

function takeKey(rest: string[]): string | undefined {
  let keySel: string | undefined;
  while (rest.length) {
    const arg = rest.shift()!;
    if (arg === "--key") {
      const value = rest.shift();
      if (!value || value.startsWith("--")) throw new Error("--key 缺少参数值");
      keySel = value;
    } else throw new Error(`未知参数：${arg}\n${USAGE}`);
  }
  return keySel;
}

export async function cmdControlMcp(rest: string[]): Promise<string> {
  const sub = (rest.shift() ?? "print-config").toLowerCase();
  if (sub === "help" || sub === "--help" || sub === "-h") return USAGE;
  if (sub === "instructions") {
    if (rest.length) throw new Error(`instructions 不接受参数\n${USAGE}`);
    return CONTROL_MCP_GUIDE;
  }
  if (sub === "proxy") {
    const keySel = takeKey(rest);
    const key = keySel ? pickKey(keySel) : undefined;
    const { runControlProxy } = await import("../../control-mcp/client/proxy.js");
    await runControlProxy(controlDataDir(key));
    return "";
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

  const key = keySel ? pickKey(keySel) : undefined;
  const { proxyRuntimePath, probeControlRuntime } =
    await import("../../control-mcp/client/proxy-backend.js");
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
