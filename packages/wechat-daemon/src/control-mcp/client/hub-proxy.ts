import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createLogger } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import type { ControlContext, ControlSource } from "../shared/protocol.js";
import { createHubServer } from "../hub/hub-tools.js";

const log = createLogger("control-mcp");

function envSource(env: NodeJS.ProcessEnv = process.env): ControlSource {
  const role = env.WEMIND_CONTROL_ROLE?.trim().toLowerCase();
  return role === "brain" || role === "worker" ? role : "external";
}

export type HubProxy = {
  close: () => Promise<void>;
};

/**
 * 从进程环境构造 stdio 代理的身份：WeMind 托管的 brain/worker 必须同时带角色和固定账号，
 * 缺账号时直接报错，避免悄悄落到默认账号操作错账号；外部客户端没有固定账号。
 */
export function hubProxyContext(env: NodeJS.ProcessEnv = process.env): ControlContext {
  const source = envSource(env);
  // external 客户端（含被 worker 启动的外部子进程）只认自身角色，不透传残留的账号/任务身份。
  const rawAccount = env.WEMIND_CONTROL_ACCOUNT?.trim() || undefined;
  const account = source === "brain" || source === "worker" ? rawAccount : undefined;
  if ((source === "brain" || source === "worker") && !account) {
    throw new Error(
      `缺少 WEMIND_CONTROL_ACCOUNT：${source} 角色的控制 MCP 必须由 WeMind 注入固定账号。`,
    );
  }
  const rawTaskId = source === "worker" ? env.WEMIND_TASK_ID?.trim() : undefined;
  const taskId =
    rawTaskId && Number.isInteger(Number(rawTaskId)) && Number(rawTaskId) > 0
      ? Number(rawTaskId)
      : undefined;
  // dataDir 只给内部 brain/worker 用；外部客户端继承到 WECHAT_DATA_DIR 时仍按注册表/默认账号。
  const dataDir =
    source === "brain" || source === "worker"
      ? env.WECHAT_DATA_DIR?.trim() || undefined
      : undefined;
  return {
    source,
    ...(account ? { account } : {}),
    ...(taskId ? { taskId } : {}),
    ...(dataDir ? { dataDir } : {}),
    ...(process.cwd() ? { cwd: process.cwd() } : {}),
  };
}

/**
 * 固定 stdio 入口：所有客户端都启动它，由 hub 按工具调用参数或注入的身份路由到账号 daemon。
 */
export async function runHubProxy(): Promise<void> {
  const context = hubProxyContext();
  const server = createHubServer({ version: CLI_VERSION, context });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info(`控制 MCP hub stdio 代理就绪 v${CLI_VERSION}`);
  let closing = false;
  await new Promise<void>((resolve) => {
    const shutdown = (signal: string): void => {
      if (closing) return;
      closing = true;
      log.info(`收到 ${signal}，关闭 hub 代理`);
      resolve();
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.stdin.once("end", () => shutdown("stdin end"));
    process.stdin.once("close", () => shutdown("stdin close"));
  });
  await server.close().catch(() => undefined);
}
