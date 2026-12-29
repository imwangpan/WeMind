/**
 * 任务表的兼容入口：内部状态与逻辑已迁到 `createTaskRuntime()`（Phase 2）。
 *
 * daemon 组合根（boot）应创建自己的 TaskRuntime 并注入 DeliveryService/HistoryPort；
 * 这里保留默认单例与 setter，只服务旧测试和尚未迁移的调用方，Phase 3 后会继续收敛。
 */
import { createTaskRuntime, type TaskRuntimeDeps } from "./task-runtime.js";
import { ProgressService } from "../daemon/turn/progress.js";

export type {
  TaskStatus,
  TaskOrigin,
  InjectPayload,
  TaskMessageMeta,
  InjectDelivery,
  Task,
  TaskRecipient,
  TaskStateSnapshot,
} from "./task-runtime.js";

// 旧单例/旧测试的进程级共享默认实例；正式 daemon 由 boot 用真实发送预算注入并 install。
const defaultProgress = new ProgressService({ budgetOf: () => ({ count: 0 }), consecLimit: 10 });
let defaultRuntime = createTaskRuntime({ progress: defaultProgress });

export function configureTaskRuntime(deps: Partial<TaskRuntimeDeps>): void {
  defaultRuntime.configure(deps);
}
export function getDefaultTaskRuntime() {
  return defaultRuntime;
}
export function installTaskRuntime(runtime: ReturnType<typeof createTaskRuntime>): void {
  defaultRuntime = runtime;
}

export const initTasks: typeof defaultRuntime.initTasks = (...args) =>
  defaultRuntime.initTasks(...args);
export const liveTasks: typeof defaultRuntime.liveTasks = (...args) =>
  defaultRuntime.liveTasks(...args);
export const pendingTasks: typeof defaultRuntime.pendingTasks = (...args) =>
  defaultRuntime.pendingTasks(...args);
export const awaitingTasks: typeof defaultRuntime.awaitingTasks = (...args) =>
  defaultRuntime.awaitingTasks(...args);
export const interruptedTasks: typeof defaultRuntime.interruptedTasks = (...args) =>
  defaultRuntime.interruptedTasks(...args);
export const listTasks: typeof defaultRuntime.listTasks = (...args) =>
  defaultRuntime.listTasks(...args);
export const findRecipientTask: typeof defaultRuntime.findRecipientTask = (...args) =>
  defaultRuntime.findRecipientTask(...args);
export const hasRunningTask: typeof defaultRuntime.hasRunningTask = (...args) =>
  defaultRuntime.hasRunningTask(...args);
export const runningTaskCount: typeof defaultRuntime.runningTaskCount = (...args) =>
  defaultRuntime.runningTaskCount(...args);
export const hasActiveTask: typeof defaultRuntime.hasActiveTask = (...args) =>
  defaultRuntime.hasActiveTask(...args);
export const taskPoolSummary: typeof defaultRuntime.taskPoolSummary = (...args) =>
  defaultRuntime.taskPoolSummary(...args);
export const stripWorkerContextEcho: typeof defaultRuntime.stripWorkerContextEcho = (...args) =>
  defaultRuntime.stripWorkerContextEcho(...args);
export const taskHints: typeof defaultRuntime.taskHints = (...args) =>
  defaultRuntime.taskHints(...args);
export const renderTaskResult: typeof defaultRuntime.renderTaskResult = (...args) =>
  defaultRuntime.renderTaskResult(...args);
export const renderTaskList: typeof defaultRuntime.renderTaskList = (...args) =>
  defaultRuntime.renderTaskList(...args);
export const collabHint: typeof defaultRuntime.collabHint = (...args) =>
  defaultRuntime.collabHint(...args);
export const composeTaskPrompt: typeof defaultRuntime.composeTaskPrompt = (...args) =>
  defaultRuntime.composeTaskPrompt(...args);
export const taskSummary: typeof defaultRuntime.taskSummary = (...args) =>
  defaultRuntime.taskSummary(...args);
export const taskNotFoundMessage: typeof defaultRuntime.taskNotFoundMessage = (...args) =>
  defaultRuntime.taskNotFoundMessage(...args);
export const beginTask: typeof defaultRuntime.beginTask = (...args) =>
  defaultRuntime.beginTask(...args);
export const cancelPendingTask: typeof defaultRuntime.cancelPendingTask = (...args) =>
  defaultRuntime.cancelPendingTask(...args);
export const taskDigest: typeof defaultRuntime.taskDigest = (...args) =>
  defaultRuntime.taskDigest(...args);
export const dispatchTask: typeof defaultRuntime.dispatchTask = (...args) =>
  defaultRuntime.dispatchTask(...args);
export const taskKeyOf: typeof defaultRuntime.taskKeyOf = (...args) =>
  defaultRuntime.taskKeyOf(...args);
export const providerIssue: typeof defaultRuntime.providerIssue = (...args) =>
  defaultRuntime.providerIssue(...args);
export const recapForResume: typeof defaultRuntime.recapForResume = (...args) =>
  defaultRuntime.recapForResume(...args);
export const injectTask: typeof defaultRuntime.injectTask = (...args) =>
  defaultRuntime.injectTask(...args);
export const stopTask: typeof defaultRuntime.stopTask = (...args) =>
  defaultRuntime.stopTask(...args);
export const resetTasksForTest: typeof defaultRuntime.resetTasksForTest = (...args) =>
  defaultRuntime.resetTasksForTest(...args);
export const resumeAllInterrupted: typeof defaultRuntime.resumeAllInterrupted = (...args) =>
  defaultRuntime.resumeAllInterrupted(...args);
export const restoreTask: typeof defaultRuntime.restoreTask = (...args) =>
  defaultRuntime.restoreTask(...args);
export const handoffTask: typeof defaultRuntime.handoffTask = (...args) =>
  defaultRuntime.handoffTask(...args);
export const handoffToComputer: typeof defaultRuntime.handoffToComputer = (...args) =>
  defaultRuntime.handoffToComputer(...args);
export const localResumeText: typeof defaultRuntime.localResumeText = (...args) =>
  defaultRuntime.localResumeText(...args);
