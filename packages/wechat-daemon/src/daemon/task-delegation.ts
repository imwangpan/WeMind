import { createLogger } from "@wemind/wechat-ilink-core";

import {
  beginTask,
  cancelPendingTask,
  dispatchTask,
  findRecipientTask,
  taskSummary,
} from "../tasks/task-manager.js";

const log = createLogger("wechat-daemon/task-delegation");

/** 默认拒绝窗口：给用户 10 秒说「拒绝」；之后任务自动开始。 */
export const DELEGATION_REJECT_WINDOW_MS = 10_000;
/** 拒绝窗口过去后，再问「拒绝」时还能回一句「已经开始跑了」的时间。 */
const RECENT_STARTED_MS = 60_000;

type Pending = {
  taskId: number;
  timer: ReturnType<typeof setTimeout>;
  instruction: string;
  deadline: number;
};

type Recent = { taskId: number; at: number };

export type DelegationDispatchInput = {
  instruction: string;
  agentKey?: string;
  cwd?: string;
  context?: string;
};

export type DelegationDispatchResult = {
  ok: boolean;
  taskId?: number;
  text: string;
};

export type TaskDelegationOptions = {
  /** 发一条微信通知；失败时取消 pending，避免用户不知道任务已经派出去。 */
  notify: (owner: string, text: string) => Promise<void>;
  /** 用户拒绝后，让 brain 在当前对话继续做；不阻塞拒绝回执。 */
  resumeBrain: (owner: string, prompt: string) => void | Promise<void>;
  now?: () => number;
  windowMs?: number;
  recentMs?: number;
};

/**
 * brain 主动派活的 10 秒拒绝窗。
 *
 * - dispatch：建 pending 任务 + 发通知；窗口结束调 beginTask 真正启动；
 * - rejectLatest：取消 pending，通知用户，并让 brain 在当前对话接着做；
 * - 同一用户只保留一个 pending：新派发会先把上一个提交启动；
 * - 拒绝窗口过后再问「拒绝」，只回一句「已经开始跑了」，不取消任务。
 *
 * 这里只管时序，不碰 worker/会话；真正的任务状态在 task-manager。
 */
export class TaskDelegation {
  private readonly pending = new Map<string, Pending>();
  private readonly recent = new Map<string, Recent>();
  private lastDispatchAt = 0;
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly recentMs: number;

  constructor(private readonly opts: TaskDelegationOptions) {
    this.now = opts.now ?? Date.now;
    this.windowMs = opts.windowMs ?? DELEGATION_REJECT_WINDOW_MS;
    this.recentMs = opts.recentMs ?? RECENT_STARTED_MS;
  }

  /** 当前用户的 pending 编号（测试/状态展示用）。 */
  pendingTaskId(owner: string): number | undefined {
    return this.pending.get(owner)?.taskId;
  }

  /** 本回合是否派过任务：用于抑制 brain 的重复确认。 */
  dispatchedSince(at: number): boolean {
    return this.lastDispatchAt >= at;
  }

  /** 派一条后台任务；窗口内发通知，窗口结束自动启动。 */
  async dispatch(owner: string, input: DelegationDispatchInput): Promise<DelegationDispatchResult> {
    // 新派发先把上一个 pending 提交启动：同一用户只留一个拒绝窗口。
    this.commit(owner);

    let taskId: number | undefined;
    const ack = dispatchTask(owner, input.instruction, {
      agentKey: input.agentKey,
      cwd: input.cwd,
      context: input.context,
      origin: "brain",
      graceMs: this.windowMs,
      onTaskId: (id) => {
        taskId = id;
      },
    });
    if (!taskId || ack.startsWith("❌")) return { ok: false, text: ack };

    const task = findRecipientTask(owner, taskId);
    if (!task || task.status !== "pending") {
      return { ok: false, text: `后台任务没派出去：#${taskId} 没有进入待开始状态。` };
    }
    const deadline = task.rejectUntil ?? this.now() + this.windowMs;
    this.lastDispatchAt = this.now();
    const wait = Math.max(0, deadline - this.now());
    const timer = setTimeout(() => this.commit(owner), wait);
    // stopTask 直接删 pending 时，清掉这里的定时器，避免它稍后又 beginTask。
    task.onHeldCancel = () => {
      clearTimeout(timer);
      this.pending.delete(owner);
    };
    this.pending.set(owner, {
      taskId,
      timer,
      instruction: input.instruction,
      deadline,
    });
    this.recent.delete(owner);

    const text = `已经把「${taskSummary(input.instruction)}」交给后台任务 #${taskId} 执行了，不耽误咱们继续聊。10 秒内回复「拒绝」，我就自己接着做。`;
    try {
      await this.opts.notify(owner, text);
    } catch (e) {
      this.clearPending(owner);
      cancelPendingTask(taskId);
      log.warn(`task #${taskId} 通知失败，已取消 pending:`, String(e));
      return { ok: false, text: `后台任务没派出去：通知没发出去（${String(e)}）。我接着做。` };
    }
    return { ok: true, taskId, text };
  }

  /**
   * 处理「拒绝」：取消 pending 并让 brain 接着做；窗口已过则只回一句已经开始跑了。
   * `handled:false` 表示当前没有可取消的任务，调用方按普通消息继续走。
   */
  async rejectLatest(owner: string): Promise<{ handled: boolean; text: string }> {
    const p = this.pending.get(owner);
    if (p) {
      this.clearPending(owner);
      const cancelled = cancelPendingTask(p.taskId);
      const text = cancelled
        ? `好，已取消后台任务 #${p.taskId}，我接着做。`
        : `#${p.taskId} 已经开始跑了；要停的话回「结束任务 #${p.taskId}」。`;
      try {
        await this.opts.notify(owner, text);
      } catch (e) {
        log.warn(`task #${p.taskId} 拒绝回执发送失败:`, String(e));
      }
      if (cancelled) {
        void Promise.resolve(
          this.opts.resumeBrain(owner, this.syntheticPrompt(p.taskId, p.instruction)),
        ).catch((e) => log.warn(`task #${p.taskId} 取消后恢复 brain 失败:`, String(e)));
      }
      return { handled: true, text };
    }

    const r = this.recent.get(owner);
    if (r && this.now() - r.at <= this.recentMs) {
      const t = findRecipientTask(owner, r.taskId);
      if (t && (t.status === "running" || t.status === "waiting")) {
        const text = `#${r.taskId} 已经开始跑了；要停的话回「结束任务 #${r.taskId}」。`;
        try {
          await this.opts.notify(owner, text);
        } catch {
          /* 回执失败不改变 handled 判定 */
        }
        return { handled: true, text };
      }
      this.recent.delete(owner);
    }
    return { handled: false, text: "" };
  }

  /** stopTask 前的钩子：如果停的是 pending，清掉定时器/窗口。 */
  cancelForTask(owner: string, taskId: number): boolean {
    const p = this.pending.get(owner);
    if (!p || p.taskId !== taskId) return false;
    this.clearPending(owner);
    this.recent.delete(owner);
    return cancelPendingTask(taskId);
  }

  private commit(owner: string): void {
    const p = this.pending.get(owner);
    if (!p) return;
    this.clearPending(owner);
    if (beginTask(p.taskId)) this.recent.set(owner, { taskId: p.taskId, at: this.now() });
  }

  private clearPending(owner: string): void {
    const p = this.pending.get(owner);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(owner);
    const t = findRecipientTask(owner, p.taskId);
    if (t) t.onHeldCancel = undefined;
  }

  /** 拒绝后的 brain 提示：带摘要，避免 brain 从头重做已经想好的部分。 */
  private syntheticPrompt(taskId: number, instruction: string): string {
    return `用户拒绝了后台执行（任务 #${taskId} 已取消，后台任务还没启动，没有产生副作用）。请你在当前对话里直接完成，不要从头重做已经想好的部分。原任务摘要：${taskSummary(instruction, 200)}`;
  }
}

/** brain 派发后的确认话术：系统通知已经发过，不要再补一条。 */
export function isDelegationAckOnly(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 280) return false;
  if (/[?？]/.test(s)) return false;
  return /(交给|派给|安排给|发给)[^。！？\n]{0,30}(后台|worker|任务)|后台任务|等它写完/.test(s);
}
