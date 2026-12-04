import type {
  Action,
  Config,
  Health,
  Logs,
  Overview,
  Task,
  TaskDetail,
  TaskStatus,
} from "@wemind/ui-contract";

const BASE = import.meta.env.VITE_API_BASE ?? "/api/v1";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Success<T> {
  ok: true;
  data: T;
  version: 1;
}

interface Failure {
  ok: false;
  error: { code: string; message: string };
  version: 1;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      ...init?.headers,
    },
  });

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError(response.status, "BAD_RESPONSE", "daemon 返回了无法解析的内容");
  }

  if (!response.ok || isFailure(body)) {
    const failure = isFailure(body) ? body : undefined;
    throw new ApiError(
      response.status,
      failure?.error.code ?? "HTTP_ERROR",
      failure?.error.message ?? `请求失败（HTTP ${response.status}）`,
    );
  }

  return (body as Success<T>).data;
}

function isFailure(value: unknown): value is Failure {
  return (
    typeof value === "object" &&
    value !== null &&
    "ok" in value &&
    (value as { ok: unknown }).ok === false
  );
}

export const api = {
  health: () => request<Health>("/health"),
  overview: () => request<Overview>("/overview"),
  tasks: (status?: TaskStatus) =>
    request<Task[]>(`/tasks${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  task: (id: number) => request<TaskDetail>(`/tasks/${id}`),
  stop: (id: number) => request<Action>(`/tasks/${id}/stop`, { method: "POST" }),
  retry: (id: number) => request<Action>(`/tasks/${id}/retry`, { method: "POST" }),
  logs: (tail = 200, errors = false) =>
    request<Logs>(`/logs?tail=${tail}${errors ? "&errors=true" : ""}`),
  config: () => request<Config>("/config"),
};
