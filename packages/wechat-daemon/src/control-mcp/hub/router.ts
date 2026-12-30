import path from "node:path";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import { CONTROL_RUNTIME_FILE, type ControlContext } from "../shared/protocol.js";
import { readControlRuntimeFile } from "../shared/runtime.js";
import { hubDefaultKey, listHubAccounts, resolveHubAccount, runtimePidAlive } from "./registry.js";

export type HubCallResult = {
  content: unknown[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type HubToolCallOptions = {
  root?: string;
  context: ControlContext;
  env?: NodeJS.ProcessEnv;
};

function assertLocalUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`控制 MCP 地址不是合法 URL：${raw}`);
  }
  if (url.protocol !== "http:") throw new Error(`控制 MCP 目前只支持本机 http 地址：${raw}`);
  const host = url.hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]") {
    throw new Error(`控制 MCP 目前只允许本机地址，收到：${host}`);
  }
  return url.toString();
}

export function accountListData(root: string = WEMIND_ROOT): {
  default: string | null;
  accounts: Array<{ key: string; label: string; default: boolean; running: boolean }>;
} {
  const def = hubDefaultKey(root) ?? null;
  return {
    default: def,
    accounts: listHubAccounts(root).map((a) => ({
      key: a.key,
      label: a.label,
      default: a.key === def,
      running: a.running,
    })),
  };
}

/**
 * 把工具调用转发到所选账号的 daemon 控制服务。
 * 每次连接都重新读 runtime 文件；daemon 重启（端口/token 变化）后下一次调用自动恢复。
 */
export async function callHubTool(
  selector: string | undefined,
  toolName: string,
  args: Record<string, unknown>,
  opts: HubToolCallOptions,
): Promise<HubCallResult> {
  const root = opts.root ?? WEMIND_ROOT;
  const dataDir = opts.context.dataDir?.trim();
  const customDir = dataDir ? path.resolve(dataDir) : undefined;
  const customKey = customDir ? path.basename(customDir) : undefined;
  const internal = opts.context.source === "brain" || opts.context.source === "worker";
  // 只有内部 brain/worker 能用自定义 dataDir；外部调用即使带了 dataDir 也按账号注册表路由。
  const useCustom =
    !!customDir &&
    internal &&
    (!selector || selector === customKey || selector === opts.context.account);
  const target = useCustom
    ? { key: customKey!, label: customKey!, dataDir: customDir! }
    : resolveHubAccount(selector, root);
  const runtime = readControlRuntimeFile(`${target.dataDir}/${CONTROL_RUNTIME_FILE}`);
  const startHint = `先运行 wemind start ${target.key}。`;
  if (!runtime) {
    throw new Error(`账号 ${target.key}（${target.label}）的 daemon 没在运行：${startHint}`);
  }
  const transport = new StreamableHTTPClientTransport(new URL(assertLocalUrl(runtime.url)), {
    requestInit: {
      headers: {
        authorization: `Bearer ${runtime.token}`,
        ...(opts.context.source !== "external" ? { "x-wemind-source": opts.context.source } : {}),
        ...(opts.context.taskId ? { "x-wemind-task-id": String(opts.context.taskId) } : {}),
        ...(opts.context.cwd ? { "x-wemind-cwd": opts.context.cwd } : {}),
      },
    },
  });
  const client = new Client(
    { name: "wemind-control-hub", version: CLI_VERSION },
    { capabilities: {} },
  );
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: toolName, arguments: args });
    const content = Array.isArray((result as { content?: unknown }).content)
      ? (result as { content: unknown[] }).content
      : [];
    return {
      content,
      ...((result as { structuredContent?: Record<string, unknown> }).structuredContent
        ? {
            structuredContent: (result as { structuredContent: Record<string, unknown> })
              .structuredContent,
          }
        : {}),
      ...((result as { isError?: boolean }).isError ? { isError: true } : {}),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    // 连接失败时才做进程身份校验（Windows 上查命令行较慢，成功调用不付这个成本）。
    if (!runtimePidAlive(runtime)) {
      throw new Error(
        `账号 ${target.key}（${target.label}）的 daemon 已退出（control-mcp.json 还在），${startHint}`,
      );
    }
    throw new Error(
      `账号 ${target.key}（${target.label}）的控制 MCP 没有响应：${message}。${startHint}`,
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}
