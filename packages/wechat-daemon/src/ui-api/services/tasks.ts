import { interruptedTasks, injectTask, listTasks, stopTask } from "../../tasks/task-manager.js";
import { loadTaskStore } from "../../tasks/task-store.js";
import { statusLabel } from "../../tasks/task-table.js";
import { UiApiError } from "../errors.js";
import type { UiAction, UiTaskDetail, UiTaskRow } from "../types.js";

function summaryOf(lastOutput: string | undefined): string {
  return (lastOutput ?? "").split(/\r?\n/, 1)[0].trim().slice(0, 120);
}

function toRow(task: {
  id: number;
  agent: string;
  status: string;
  turns: number;
  startedAt: number;
  lastOutput?: string;
  cwd?: string;
  origin?: "brain" | "user" | "mcp" | "cli";
}): UiTaskRow {
  const durationMs = task.startedAt > 0 ? Math.max(0, Date.now() - task.startedAt) : 0;
  const row: UiTaskRow = {
    id: task.id,
    agent: task.agent,
    status: task.status as UiTaskRow["status"],
    statusLabel: statusLabel(task.status),
    turns: task.turns,
    startedAt: task.startedAt,
    durationMs,
    summary: summaryOf(task.lastOutput),
  };
  if (task.cwd) row.cwd = task.cwd;
  if (task.origin) row.origin = task.origin;
  return row;
}

/** 列表按编号倒序（最近的在最上面），再按状态过滤、截断。 */
export function listTaskRows(
  owner: string,
  dataDir: string,
  filter: { status?: string; limit?: number } = {},
): UiTaskRow[] {
  let rows = listTasks(owner)
    .slice()
    .sort((a, b) => b.id - a.id)
    .map(toRow);
  if (filter.status) rows = rows.filter((r) => r.status === filter.status);
  if (filter.limit && filter.limit > 0) rows = rows.slice(0, filter.limit);
  return rows;
}

/** 内存里有就用内存（含运行中细节），没有就回落到磁盘任务表（daemon 刚重启时也能看详情）。 */
export function getTaskDetail(owner: string, id: number, dataDir: string): UiTaskDetail | null {
  const live = listTasks(owner).find((t) => t.id === id);
  if (live) {
    return {
      ...toRow(live),
      key: live.key,
      ...(live.lastOutput ? { lastOutput: live.lastOutput } : {}),
    };
  }
  const stored = loadTaskStore(dataDir).tasks.find((t) => t.id === id && t.userId === owner);
  if (!stored) return null;
  return {
    ...toRow(stored),
    key: stored.key,
    ...(stored.lastOutput ? { lastOutput: stored.lastOutput } : {}),
  };
}

function requireTask(owner: string, id: number, dataDir: string): UiTaskDetail {
  const task = getTaskDetail(owner, id, dataDir);
  if (!task) throw new UiApiError(404, "TASK_NOT_FOUND", `没有 #${id} 号任务。`);
  return task;
}

/** 停止任务；语义与 `结束任务 <编号>` 完全一致（含清理待继续记录、回收 worker）。 */
export function stopTaskById(
  owner: string,
  id: number,
  dataDir: string,
  onStopped?: (id: number) => void,
): UiAction {
  const task = requireTask(owner, id, dataDir);
  let ok = false;
  const message = stopTask(owner, id, undefined, {
    onOutcome: (value) => (ok = value),
  });
  if (!ok) throw new UiApiError(409, "TASK_NOT_STOPPABLE", message || `#${id} 没能停止。`);
  onStopped?.(task.id);
  return { message };
}

/** 重试只针对「待继续」的任务：走现有续跑语义，不重新派发新任务，避免重复副作用。 */
export async function retryTaskById(owner: string, id: number, dataDir: string): Promise<UiAction> {
  const task = requireTask(owner, id, dataDir);
  if (task.status !== "interrupted") {
    throw new UiApiError(
      409,
      "TASK_NOT_RETRYABLE",
      `#${id} 当前是「${task.statusLabel}」，只有「待继续」的任务可以重试。`,
    );
  }
  const interrupted = interruptedTasks(owner).some((t) => t.id === id);
  if (!interrupted) throw new UiApiError(409, "TASK_NOT_RETRYABLE", `#${id} 不在待继续列表里。`);
  let ok = false;
  const message = await injectTask(owner, "继续", id, undefined, {
    onOutcome: (value) => (ok = value),
  });
  if (!ok) throw new UiApiError(409, "TASK_NOT_RETRYABLE", message || `#${id} 没能恢复运行。`);
  return { message };
}
