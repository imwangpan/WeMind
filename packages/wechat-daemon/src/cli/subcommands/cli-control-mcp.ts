import path from "node:path";

import { accountDir } from "@wemind/wechat-ilink-core";

import { readControlRuntime } from "../../control-mcp/server/runtime.js";
import type { ControlRuntime } from "../../control-mcp/shared/protocol.js";
import { CONTROL_MCP_GUIDE } from "../../control-mcp/shared/instructions.js";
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
    return JSON.stringify(
      {
        mcpServers: {
          wemind_control: runnable
            ? {
                command: nodePath,
                args: [stableExecPath(path.resolve(cliEntry)), "control-mcp", "proxy"],
              }
            : { command: "wemind", args: ["control-mcp", "proxy"] },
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
    const { runControlProxy } = await import("../../control-mcp/client/proxy.js");
    await runControlProxy(keySel ? accountDir(pickKey(keySel)) : undefined);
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

  if (transport === "stdio") return renderControlConfig(null, transport);

  const key = pickKey(keySel);
  const runtime = readControlRuntime(accountDir(key));
  if (!runtime) {
    throw new Error(
      `账号 ${key} 的控制 MCP 没在运行：先 wemind start ${key}，并确认没有设 WEMIND_CONTROL_MCP=0。`,
    );
  }
  return renderControlConfig(runtime, transport);
}
