#!/usr/bin/env node
import { createLogger, describeError } from "@wemind/wechat-ilink-core";

import { connectBackend, startProxy } from "./proxy.js";
import { resolveBackend } from "./runtime.js";
import { VERSION } from "./version.js";

const log = createLogger("control-mcp");

/**
 * stdio bridge：把客户端发来的 MCP 请求转给运行中的 daemon。
 *
 * 输出纪律：stdout 只走 MCP 协议帧；所有日志走 createLogger（stderr），否则客户端会解析失败。
 */
async function main(): Promise<void> {
  const backend = resolveBackend();
  log.info(`连接 WeMind daemon：${backend.url}（${backend.source}）`);
  const client = await connectBackend(backend);
  const server = await startProxy(client);
  log.info(`桥接就绪 v${VERSION}`);

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    log.info(`收到 ${signal}，关闭桥接`);
    await server.close().catch(() => undefined);
    await client.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  log.error("启动失败：", describeError(err, import.meta.url));
  process.exitCode = 1;
});
