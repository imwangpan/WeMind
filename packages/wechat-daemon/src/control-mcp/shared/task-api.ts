/** 控制 MCP / CLI 共用的任务 API 契约；只放纯类型，不引入 daemon 实现。 */

export const TASK_API_VERSION = 1 as const;

export type TaskApiAction = "list" | "show" | "reply" | "dispatch" | "stop" | "restore" | "handoff";

export type TaskApiStatus = "pending" | "running" | "waiting" | "interrupted" | "on_computer";

export type TaskApiDelivery = "immediate" | "queued" | "resumed" | "steered";

export type TaskView = {
  taskId: number;
  owner: string;
  agent: string;
  status: TaskApiStatus;
  statusLabel: string;
  turns: number;
  startedAt: number | null;
  cwd: string | null;
  origin: string | null;
  lastOutput?: string;
  /** 派发时由任务说明截出的摘要；旧任务没有。 */
  summary?: string;
  /** 当前绑定的 agent 会话 ID；转回电脑继续时用来生成 resume 命令。 */
  sessionId?: string;
  queuedMessages: number;
};

export type TaskApiErrorCode =
  | "invalid_argument"
  | "task_not_found"
  | "task_forbidden"
  | "task_busy"
  | "worker_dispatch_disabled"
  | "worker_identity_required"
  | "self_message_forbidden"
  | "queue_full"
  | "pool_full"
  | "daemon_unavailable"
  | "daemon_too_old"
  | "request_conflict"
  | "internal_error";

export type TaskApiError = {
  code: TaskApiErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
};

export type TaskApiMeta = {
  requestId?: string;
  daemonPid: number;
  generatedAt: number;
  source: "daemon";
};

export type TaskApiSuccess<T> = {
  schemaVersion: typeof TASK_API_VERSION;
  ok: true;
  data: T;
  meta: TaskApiMeta;
};

export type TaskApiFailure = {
  schemaVersion: typeof TASK_API_VERSION;
  ok: false;
  error: TaskApiError;
  meta: TaskApiMeta;
};

export type TaskApiResponse<T = unknown> = TaskApiSuccess<T> | TaskApiFailure;

export type TaskApiRequest =
  | { action: "list"; status?: TaskApiStatus; limit?: number }
  | { action: "show"; taskId: number; full?: boolean }
  | {
      action: "reply";
      taskId: number;
      text: string;
      requestId?: string;
      fromTaskId?: number;
      expectsReply?: boolean;
    }
  | {
      action: "dispatch";
      instruction: string;
      context?: string;
      agent?: string;
      cwd?: string;
      requestId?: string;
    }
  | { action: "stop"; taskId?: number | "all"; taskIds?: number[]; mode?: "stop" | "end" }
  | { action: "restore"; taskId?: number; query?: string; requestId?: string }
  | {
      action: "handoff";
      sessionId?: string;
      agent?: string;
      cwd?: string;
      summary?: string;
      requestId?: string;
    };

export type TaskApiReplyData = {
  taskId: number;
  messageId: string;
  delivery: TaskApiDelivery;
  expectsReply: boolean;
};

export type TaskApiDispatchData = {
  taskId: number;
  status: "starting";
};

export type TaskApiStopData = {
  text: string;
};

export type TaskApiRestoreData = {
  text: string;
};

export type TaskApiHandoffData = {
  taskId: number;
  status: "waiting" | "on_computer";
  text: string;
};

export type TaskApiListData = {
  tasks: TaskView[];
};

export type TaskApiShowData = {
  task: TaskView;
};

export const TASK_API_PATH = "/api/tasks";
