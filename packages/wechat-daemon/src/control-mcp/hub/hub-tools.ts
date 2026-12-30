import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { CLI_VERSION } from "../../shared/version.js";
import { registerAccountFreeTools } from "../shared/account-free-tools.js";
import {
  CONTROL_HUB_GUIDE,
  CONTROL_MCP_GUIDE,
  WORKER_CONTROL_MCP_GUIDE,
} from "../shared/instructions.js";
import {
  ACCOUNT_ARG_SHAPE,
  CONTROL_ACCOUNT_TOOLS,
  controlToolAllowedForSource,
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

// 配置型 direct Agent 通过固定 HTTP 配置连 hub，进程环境变量到不了工具侧；
// 由调用方在工具参数里显式声明角色：brain 才有派发/恢复/结束；handoff 对 brain 和外部本地 Agent 开放，worker 不能用。
const ROLE_ARG_SHAPE = {
  role: z
    .enum(["brain", "worker", "external"])
    .optional()
    .describe(
      "WeMind 角色：配置型 direct brain/worker 必须传 brain 或 worker 并同时传 account；外部客户端可省略或传 external（与 worker 同样受限）。",
    ),
} satisfies z.ZodRawShape;

/**
 * 构造多账号工具面：账号无关工具本地执行；账号相关工具追加可选 account 参数并转发到目标 daemon。
 * hub HTTP 服务与 stdio hub 模式共用这一份实现。
 */
export function createHubServer(opts: HubServerOptions): McpServer {
  const pinnedAccount = opts.context.account?.trim() || undefined;
  const guide = pinnedAccount
    ? opts.context.source === "worker"
      ? WORKER_CONTROL_MCP_GUIDE
      : CONTROL_MCP_GUIDE
    : CONTROL_HUB_GUIDE;
  const server = new McpServer(
    { name: "wemind_control_hub", version: opts.version ?? CLI_VERSION },
    { instructions: guide },
  );

  registerAccountFreeTools(server, { helpText: guide });

  // 外部共享配置才需要列账号；WeMind 内部 brain/worker 已固定账号，不暴露其它账号。
  if (!pinnedAccount) {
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
  }

  for (const def of CONTROL_ACCOUNT_TOOLS) {
    // 只有固定 stdio 身份在注册阶段就能确定角色；共享工具面要保留 brain 才能用的工具，到调用时再按 role 判权。
    if (pinnedAccount && !controlToolAllowedForSource(def.name, opts.context.source)) continue;
    // 固定账号的内部会话不暴露 account 参数，避免模型试图切账号；外部配置才带可选 account。
    const shape: z.ZodRawShape = pinnedAccount
      ? { ...def.shape }
      : { ...def.shape, ...ACCOUNT_ARG_SHAPE, ...ROLE_ARG_SHAPE };
    const inputSchema =
      def.name === "wemind_attach_file" ? z.object(shape).strict() : z.object(shape);
    const description =
      opts.context.source === "worker"
        ? (def.workerDescription ?? def.description)
        : def.description;
    server.registerTool(
      def.name,
      {
        title: def.title,
        description,
        ...(def.annotations ? { annotations: def.annotations } : {}),
        inputSchema,
      },
      async (args: Record<string, unknown>) => {
        try {
          const { account, role: rawRole, ...rest } = args;
          const requestedRole =
            !pinnedAccount &&
            (rawRole === "brain" || rawRole === "worker" || rawRole === "external")
              ? rawRole
              : undefined;
          if (!pinnedAccount && rawRole !== undefined && !requestedRole) {
            return errorResult(
              `无效的 role：${String(rawRole)}（只接受 brain / worker / external）`,
            ) as never;
          }
          const effectiveRole = pinnedAccount
            ? opts.context.source
            : (requestedRole ?? opts.context.source);
          if (!controlToolAllowedForSource(def.name, effectiveRole)) {
            const message =
              def.name === "wemind_task_handoff"
                ? "工具 wemind_task_handoff 仅 brain 角色和外部本地 Agent 可用：worker 不能移交会话。"
                : `工具 ${def.name} 仅 brain 角色可用：外部客户端与 worker 不能调用；配置型 direct brain 需同时传 role: "brain" 和固定 account。`;
            return errorResult(message) as never;
          }
          const selector =
            pinnedAccount ??
            (typeof account === "string" && account.trim() ? account.trim() : undefined);
          if (
            !pinnedAccount &&
            (requestedRole === "brain" || requestedRole === "worker") &&
            !selector
          ) {
            return errorResult(
              `内部角色 ${effectiveRole} 调用 ${def.name} 时必须同时传 account。`,
            ) as never;
          }
          const context: ControlContext = { ...opts.context, source: effectiveRole };
          if (selector) context.account = selector;
          else delete context.account;
          return (await callHubTool(selector, def.name as ControlAccountToolName, rest, {
            ...(opts.root ? { root: opts.root } : {}),
            context,
          })) as never;
        } catch (e) {
          return errorResult(e instanceof Error ? e.message : String(e)) as never;
        }
      },
    );
  }

  return server;
}
