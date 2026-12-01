import { createLogger } from "@wemind/wechat-ilink-core";

import {
  beginTask,
  cancelPendingTask,
  dispatchTask,
  findRecipientTask,
  taskHints,
  taskSummary,
} from "../tasks/task-manager.js";

const log = createLogger("wechat-daemon/task-delegation");

/** 默认拒绝窗口：给用户 10 秒说「拒绝」；之后任务自动开始。 */
export const DELEGATION_REJECT_WINDOW_MS = 10_000;
/** 拒绝窗口过去后，再问「拒绝」时还能回一句「已经开始跑了」的时间。 */
const RECENT_STARTED_MS = 60_000;

type Pending = {
  taskId: number;
  timer?: ReturnType<typeof setTimeout>;
  instruction: string;
  deadline: number;
  /** 给用户看的那条通知文本；brain 把它作为最终回复发出。 */
  text: string;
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
  /** 发拒绝/已开始回执；初始派发通知不在这里发，由 brain 的最终回复发出。 */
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
 * - dispatch：只建 pending 任务并返回给用户的通知文本，不直接发微信；
 * - 最终回复发出后由调用方 armAfterReply()，窗口结束调 beginTask 真正启动；
 * - rejectLatest：取消 pending，通知用户，并让 brain 在当前对话接着做；
 * - 同一回合可以有多条 pending；每条有自己的窗口和定时器，互不提前提交；
 * - 拒绝窗口过后再问「拒绝」，只回一句「已经开始跑了」，不取消任务。
 *
 * 这里只管时序，不碰 worker/会话；真正的任务状态在 task-manager。
 */
export class TaskDelegation {
  private readonly pending = new Map<string, Map<number, Pending>>();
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

  private bucket(owner: string): Map<number, Pending> {
    let bucket = this.pending.get(owner);
    if (!bucket) {
      bucket = new Map();
      this.pending.set(owner, bucket);
    }
    return bucket;
  }

  private allPending(owner: string): Pending[] {
    return [...this.bucket(owner).values()];
  }

  /** 当前用户最后一个 pending 编号（测试/状态展示用）。 */
  pendingTaskId(owner: string): number | undefined {
    const all = this.allPending(owner);
    return all[all.length - 1]?.taskId;
  }

  /** 当前所有 pending 的用户通知文本；最终回复为空时用它兜底。 */
  pendingText(owner: string): string | undefined {
    const texts = this.allPending(owner).map((p) => p.text);
    return texts.length ? texts.join("\n\n") : undefined;
  }

  /** 用户已经看到任务编号时，至少补上拒绝窗口的提示。 */
  rejectHint(): string {
    return "10 秒内回复「拒绝」，我就自己接着做。";
  }

  /** 本回合是否派过任务：用于判断最终回复后要不要启动拒绝窗。 */
  dispatchedSince(at: number): boolean {
    return this.lastDispatchAt >= at;
  }

  /**
   * 派一条后台任务：建 pending，返回给用户的通知文本。
   * 此时不启动 10 秒计时，等 brain 的最终回复真正发出后再 armAfterReply()。
   */
  async dispatch(owner: string, input: DelegationDispatchInput): Promise<DelegationDispatchResult> {
    let taskId: number | undefined;
    // graceMs 只用来让 task-manager 建 pending；真正的窗口由 armAfterReply 设置。
    const ack = dispatchTask(owner, input.instruction, {
      agentKey: input.agentKey,
      cwd: input.cwd,
      context: input.context,
      origin: "brain",
      graceMs: 1,
      onTaskId: (id) => {
        taskId = id;
      },
    });
    if (!taskId || ack.startsWith("❌")) return { ok: false, text: ack };

    const task = findRecipientTask(owner, taskId);
    if (!task || task.status !== "pending") {
      return { ok: false, text: `后台任务没派出去：#${taskId} 没有进入待开始状态。` };
    }
    const text = `已经把「${taskSummary(input.instruction)}」交给后台任务 #${taskId} 执行了，不耽误咱们继续聊。10 秒内回复「拒绝」，我就自己接着做。\n${taskHints(task)}`;
    this.lastDispatchAt = this.now();
    task.rejectUntil = undefined;
    const entry: Pending = { taskId, instruction: input.instruction, deadline: 0, text };
    // stopTask 直接删 pending 时，清掉这里的定时器，避免它稍后又 beginTask。
    task.onHeldCancel = () => {
      if (entry.timer) clearTimeout(entry.timer);
      this.bucket(owner).delete(entry.taskId);
    };
    this.bucket(owner).set(taskId, entry);
    this.recent.delete(owner);
    return { ok: true, taskId, text };
  }

  /**
   * 最终回复已经发出：从这一刻开始 10 秒拒绝窗。
   * 返回 false 表示 pending 已不存在或任务已被别处启动/取消。
   */
  armAfterReply(owner: string): boolean {
    const all = this.allPending(owner);
    if (!all.length) return false;
    let armed = false;
    for (const p of all) {
      if (p.timer) {
        armed = true;
        continue;
      }
      const task = findRecipientTask(owner, p.taskId);
      if (!task || task.status !== "pending") {
        this.clearPending(owner, p.taskId);
        continue;
      }
      const deadline = this.now() + this.windowMs;
      p.deadline = deadline;
      task.rejectUntil = deadline;
      p.timer = setTimeout(() => this.commit(owner, p.taskId), this.windowMs);
      armed = true;
    }
    return armed;
  }

  /**
   * 处理「拒绝」：取消 pending 并让 brain 接着做；窗口已过则只回一句已经开始跑了。
   * `handled:false` 表示当前没有可取消的任务，调用方按普通消息继续走。
   */
  async rejectLatest(owner: string): Promise<{ handled: boolean; text: string }> {
    const all = this.allPending(owner);
    const p = all[all.length - 1];
    if (p) {
      this.clearPending(owner, p.taskId);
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

  /** 最终回复发送失败时，取消本回合所有还没启动的 pending。 */
  cancelAllPending(owner: string): number[] {
    const ids = this.allPending(owner).map((p) => p.taskId);
    for (const id of ids) {
      this.clearPending(owner, id);
      cancelPendingTask(id);
    }
    this.recent.delete(owner);
    return ids;
  }

  /** stopTask 前的钩子：如果停的是 pending，清掉定时器/窗口。 */
  cancelForTask(owner: string, taskId: number): boolean {
    const p = this.bucket(owner).get(taskId);
    if (!p) return false;
    this.clearPending(owner, taskId);
    this.recent.delete(owner);
    return cancelPendingTask(taskId);
  }

  private commit(owner: string, taskId: number): void {
    const p = this.bucket(owner).get(taskId);
    if (!p) return;
    this.clearPending(owner, taskId);
    if (beginTask(p.taskId)) this.recent.set(owner, { taskId: p.taskId, at: this.now() });
  }

  private clearPending(owner: string, taskId: number): void {
    const bucket = this.bucket(owner);
    const p = bucket.get(taskId);
    if (!p) return;
    if (p.timer) clearTimeout(p.timer);
    bucket.delete(taskId);
    if (!bucket.size) this.pending.delete(owner);
    const t = findRecipientTask(owner, p.taskId);
    if (t) t.onHeldCancel = undefined;
  }

  /** 拒绝后的 brain 提示：带摘要，避免 brain 从头重做已经想好的部分。 */
  private syntheticPrompt(taskId: number, instruction: string): string {
    return `用户拒绝了后台执行（任务 #${taskId} 已取消，后台任务还没启动，没有产生副作用）。请你在当前对话里直接完成，不要从头重做已经想好的部分。原任务摘要：${taskSummary(instruction, 200)}`;
  }
}
