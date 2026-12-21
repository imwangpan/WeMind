/**
 * 用户级进度服务：所有可见/不可见进度（大脑心跳、工具进度、任务工具进度）统一经过这里，
 * 由它决定「发不发、发哪条、会不会到线暂停、是否熔断」，以及是否发暂停提示。
 *
 * 状态按用户（token 窗口）保存：暂停状态不随回合结束解除，只有新消息/「继续」换 token 时
 * 通过 reset() 一起重置预算与暂停状态。
 */
import { createLogger, type MessageItem } from "@wemind/wechat-ilink-core";

import { planProgressEmission } from "./turn-policy.js";

const log = createLogger("wechat-daemon");

export type ProgressOptions = {
  countBudget?: boolean;
  visible?: boolean;
};

export type ProgressContent =
  | { kind: "text"; text: string; opts?: ProgressOptions }
  | { kind: "item"; item: MessageItem; fallbackText?: string; opts?: ProgressOptions };

export type ProgressReceiptLike = { ok: boolean; error?: string };

/** 实际出站发送；由调用方绑定当前回合/任务的 DeliveryService 与目标。 */
export type ProgressSend = (content: ProgressContent) => Promise<ProgressReceiptLike>;

export type ProgressNotifyRequest = {
  userId: string;
  content: ProgressContent;
  /** 到线时给用户看的暂停提示文案；不传表示静默暂停（例如任务进度不单独提示）。 */
  pauseNotice?: string;
  /** 连续失败多少次后熔断；缺省用服务默认值（3）。 */
  maxFailures?: number;
  send: ProgressSend;
};

export type ProgressNotifyResult = {
  /** 本次内容是否被受理发送（false = 暂停/熔断/到线跳过等）。 */
  accepted: boolean;
  /** 本次触发的实际发送（含到线暂停提示）全部结束。 */
  settled: Promise<void>;
};

export type ProgressPort = {
  notify(req: ProgressNotifyRequest): ProgressNotifyResult;
  /** 记录用户侧有活动（事件等），心跳据此判断静默时长。 */
  touch(userId: string): void;
  /** 距该用户最近一次活动（进度发送/事件）的毫秒数。 */
  idleMs(userId: string): number;
  pausedOf(userId: string): boolean;
  /** 是否处于「已发暂停提示、等待用户回复继续」的等待段（任务静默暂停不算）。 */
  awaitingContinueOf(userId: string): boolean;
  /** 新 token 窗口开始：清空连发计数对应的暂停/熔断/失败状态。 */
  reset(userId: string): void;
};

export type ProgressServiceDeps = {
  /** 读取发送管线维护的该用户连发预算（实时引用）。 */
  budgetOf: (to: string) => { count: number };
  consecLimit: number;
  /** 正在跑的任务数：每个都要留一条额度给结果，大脑可用上限相应减少。 */
  reserved?: (to: string) => number;
  maxFailures?: number;
  now?: () => number;
  logger?: { warn(msg: string, ...rest: unknown[]): void };
};

type UserProgressState = {
  paused: boolean;
  awaitingContinue: boolean;
  lastAt: number;
  failures: number;
  disabled: boolean;
};

export class ProgressService implements ProgressPort {
  private readonly states = new Map<string, UserProgressState>();
  private readonly now: () => number;
  private readonly logger: { warn(msg: string, ...rest: unknown[]): void };

  constructor(private readonly deps: ProgressServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? { warn: (msg) => log.warn(msg) };
  }

  notify(req: ProgressNotifyRequest): ProgressNotifyResult {
    const st = this.stateOf(req.userId);
    const settled = Promise.resolve();
    if (st.disabled || st.paused) return { accepted: false, settled };
    const budget = this.deps.budgetOf(req.userId);
    const plan = planProgressEmission(
      budget.count,
      this.deps.consecLimit,
      req.content.opts,
      this.deps.reserved?.(req.userId) ?? 0,
    );
    if (plan.kind === "skip") return { accepted: false, settled };
    if (plan.kind === "pause") {
      st.paused = true;
      st.awaitingContinue = !!req.pauseNotice;
      if (!req.pauseNotice) return { accepted: false, settled };
      return {
        accepted: false,
        settled: this.dispatch(req, st, { kind: "text", text: req.pauseNotice }),
      };
    }
    return { accepted: true, settled: this.dispatch(req, st, req.content) };
  }

  touch(userId: string): void {
    this.stateOf(userId).lastAt = this.now();
  }

  idleMs(userId: string): number {
    return Math.max(0, this.now() - this.stateOf(userId).lastAt);
  }

  pausedOf(userId: string): boolean {
    return this.states.get(userId)?.paused ?? false;
  }

  awaitingContinueOf(userId: string): boolean {
    return this.states.get(userId)?.awaitingContinue ?? false;
  }

  reset(userId: string): void {
    this.states.set(userId, {
      paused: false,
      awaitingContinue: false,
      lastAt: this.now(),
      failures: 0,
      disabled: false,
    });
  }

  private stateOf(userId: string): UserProgressState {
    let st = this.states.get(userId);
    if (!st) {
      st = {
        paused: false,
        awaitingContinue: false,
        lastAt: this.now(),
        failures: 0,
        disabled: false,
      };
      this.states.set(userId, st);
    }
    return st;
  }

  private dispatch(
    req: ProgressNotifyRequest,
    st: UserProgressState,
    content: ProgressContent,
  ): Promise<void> {
    st.lastAt = this.now();
    const maxFailures = req.maxFailures ?? this.deps.maxFailures ?? 3;
    let pending: Promise<ProgressReceiptLike>;
    try {
      pending = req.send(content);
    } catch (e) {
      this.recordFailure(st, maxFailures, String(e));
      return Promise.resolve();
    }
    return pending.then(
      (r) => {
        if (r && r.ok === false) {
          this.recordFailure(st, maxFailures, r.error ?? "progress send failed");
          return;
        }
        st.failures = 0;
      },
      (e) => this.recordFailure(st, maxFailures, String(e)),
    );
  }

  private recordFailure(st: UserProgressState, maxFailures: number, reason: string): void {
    st.awaitingContinue = false; // 暂停提示没发出去：用户没看到提示，不能再吞「继续」
    st.failures += 1;
    if (st.failures >= maxFailures && !st.disabled) {
      st.disabled = true;
      this.logger.warn(`progress disabled for this turn after ${st.failures} consecutive failures`);
    }
    this.logger.warn("progress send failed:", reason);
  }
}
