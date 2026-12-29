import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { createLogger } from "@wemind/wechat-ilink-core";

import { CLI_VERSION } from "../../shared/version.js";
import type { ControlContext, ControlSource } from "../shared/protocol.js";
import { createHubServer } from "../hub/hub-tools.js";

const log = createLogger("control-mcp");

function envSource(): ControlSource {
  const role = process.env.WEMIND_CONTROL_ROLE;
  return role === "brain" || role === "worker" ? role : "external";
}

export type HubProxy = {
  close: () => Promise<void>;
};

/**
 * stdio 外部代理的多账号模式：不依赖 hub 进程，直接按账号读取各 daemon 的 runtime 转发。
 */
export async function runHubProxy(): Promise<void> {
  const rawTaskId = process.env.WEMIND_TASK_ID?.trim();
  const taskId =
    rawTaskId && Number.isInteger(Number(rawTaskId)) && Number(rawTaskId) > 0
      ? Number(rawTaskId)
      : undefined;
  const context: ControlContext = {
    source: envSource(),
    ...(taskId ? { taskId } : {}),
    ...(process.cwd() ? { cwd: process.cwd() } : {}),
  };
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
