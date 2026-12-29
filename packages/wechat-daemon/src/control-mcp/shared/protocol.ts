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
  /** CLI 用的本地 REST 地址；旧 runtime 没有时按 url 推导。 */
  apiUrl?: string;
  token: string;
  /** 是否校验 Bearer；`WEMIND_CONTROL_AUTH=0` 时为 false。旧文件缺省按 true。 */
  auth: boolean;
  version: string;
  startedAt: number;
};

export const CONTROL_RUNTIME_FILE = "control-mcp.json";
export const CONTROL_PROTOCOL = 1 as const;

export type ControlSource = "brain" | "worker" | "external";

export type ControlContext = {
  source: ControlSource;
  /** WeMind 注入的固定账号（brain/worker）；外部客户端不带，按工具参数或默认账号选。 */
  account?: string;
  /** 控制 MCP 来自哪条 worker 任务；brain/external 通常没有。 */
  taskId?: number;
  /** 发起 MCP 请求的客户端工作目录（proxy 透传）；用于记忆作用域解析。 */
  cwd?: string;
  /** 调用方显式的数据目录（前台直跑/自定义 WECHAT_DATA_DIR 时用于直连该账号 runtime）。 */
  dataDir?: string;
};

/** wemind_attach_file 的返回值；成功只代表已暂存，不代表已发送。 */
export type AttachFileResult =
  | {
      ok: true;
      staged: true;
      kind: "image" | "file" | "video";
      name: string;
      size: number;
      alreadyStaged: boolean;
      note: string;
    }
  | { ok: false; error: { code: string; message: string; hint?: string } };
