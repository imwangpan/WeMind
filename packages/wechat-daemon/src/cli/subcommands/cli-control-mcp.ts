import { accountDir } from "@wemind/wechat-ilink-core";

import { readControlRuntime, type ControlRuntime } from "../../control-mcp/runtime.js";
import { pickKey } from "../cli-context.js";

const USAGE = `用法: wemind control-mcp print-config [--http|--stdio] [--key <key|label>]

  --http    打印 HTTP 直连配置（默认；带 Bearer token）
  --stdio   打印 stdio bridge 配置（bridge 自动读 token，不用手写）
  --key     指定账号；省略用默认账号（可写 key 或 label）`;

export type ControlTransport = "http" | "stdio";

/**
 * 只做纯格式化，方便测试与以后加 TOML 等格式。
 * HTTP 的 headers 只在 daemon 开启 Bearer 时出现；`WEMIND_CONTROL_AUTH=0` 时省略。
 */
export function renderControlConfig(runtime: ControlRuntime, transport: ControlTransport): string {
  if (transport === "stdio") {
    return JSON.stringify(
      {
        mcpServers: {
          wemind_control: {
            command: "npx",
            args: ["-y", "@wemind/control-mcp"],
          },
        },
      },
      null,
      2,
    );
  }
  const server: Record<string, unknown> = {
    type: "http",
    url: runtime.url,
  };
  if (runtime.auth) server.headers = { Authorization: `Bearer ${runtime.token}` };
  return JSON.stringify({ mcpServers: { wemind_control: server } }, null, 2);
}

export function cmdControlMcp(rest: string[]): string {
  const sub = (rest.shift() ?? "print-config").toLowerCase();
  if (sub === "help" || sub === "--help" || sub === "-h") return USAGE;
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

  const key = pickKey(keySel);
  const runtime = readControlRuntime(accountDir(key));
  if (!runtime) {
    throw new Error(
      `账号 ${key} 的控制 MCP 没在运行：先 wemind start ${key}，并确认没有设 WEMIND_CONTROL_MCP=0。`,
    );
  }
  return renderControlConfig(runtime, transport);
}
