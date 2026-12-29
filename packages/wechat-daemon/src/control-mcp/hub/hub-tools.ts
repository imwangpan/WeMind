import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { CLI_VERSION } from "../../shared/version.js";
import { registerAccountFreeTools } from "../shared/account-free-tools.js";
import { CONTROL_HUB_GUIDE } from "../shared/instructions.js";
import {
  ACCOUNT_ARG_SHAPE,
  CONTROL_ACCOUNT_TOOLS,
  type ControlAccountToolName,
} from "../shared/tool-catalog.js";
import type { ControlContext } from "../shared/protocol.js";
import { accountListData, callHubTool, type HubCallResult } from "./router.js";

export type HubServerOptions = {
  version?: string;
  root?: string;
  context: ControlContext;
};

function errorResult(message: string): HubCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function jsonResult(text: string, data: unknown): HubCallResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: { data } as Record<string, unknown>,
  };
}

/**
 * 构造多账号工具面：账号无关工具本地执行；账号相关工具追加可选 account 参数并转发到目标 daemon。
 * hub HTTP 服务与 stdio hub 模式共用这一份实现。
 */
export function createHubServer(opts: HubServerOptions): McpServer {
  const server = new McpServer(
    { name: "wemind_control_hub", version: opts.version ?? CLI_VERSION },
    { instructions: CONTROL_HUB_GUIDE },
  );

  registerAccountFreeTools(server, { helpText: CONTROL_HUB_GUIDE });

  server.registerTool(
    "wemind_account_list",
    {
      title: "List WeMind accounts",
      description:
        "List all registered WeMind accounts, the default account, and whether each account's daemon is running. No token is exposed.",
      inputSchema: {},
    },
    async () => {
      const data = accountListData(opts.root);
      const lines = data.accounts.length
        ? data.accounts.map(
            (a) =>
              `${a.default ? "*" : " "} ${a.key}（${a.label}）${a.running ? "运行中" : "未运行"}`,
          )
        : ["还没有登录任何账号。"];
      return jsonResult(
        `默认账号：${data.default ?? "无"}\n${lines.join("\n")}\n${JSON.stringify(data, null, 2)}`,
        data,
      ) as never;
    },
  );

  for (const def of CONTROL_ACCOUNT_TOOLS) {
    const shape: z.ZodRawShape = { ...def.shape, ...ACCOUNT_ARG_SHAPE };
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        ...(def.annotations ? { annotations: def.annotations } : {}),
        inputSchema: z.object(shape as z.ZodRawShape).strict(),
      },
      async (args: Record<string, unknown>) => {
        try {
          const { account, ...rest } = args;
          return (await callHubTool(
            typeof account === "string" ? account : undefined,
            def.name as ControlAccountToolName,
            rest,
            { ...(opts.root ? { root: opts.root } : {}), context: opts.context },
          )) as never;
        } catch (e) {
          return errorResult(e instanceof Error ? e.message : String(e)) as never;
        }
      },
    );
  }

  return server;
}
