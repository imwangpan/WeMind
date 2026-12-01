/**
 * 控制 MCP 的本机契约。
 *
 * daemon 写 `control-mcp.json`，stdio proxy 读同一个文件；两边只共享字段与协议版本，
 * 不共享 server/client 的实现，避免代理把 daemon 的 tasks/agents 依赖带进来。
 */
export type ControlRuntime = {
  protocol: 1;
  pid: number;
  url: string;
  token: string;
  /** 是否校验 Bearer；`WEMIND_CONTROL_AUTH=0` 时为 false。旧文件缺省按 true。 */
  auth: boolean;
  version: string;
  startedAt: number;
};

export const CONTROL_RUNTIME_FILE = "control-mcp.json";
export const CONTROL_PROTOCOL = 1 as const;

export type ControlSource = "brain" | "external";
