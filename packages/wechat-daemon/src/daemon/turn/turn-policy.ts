/** 心跳间隔优先级：启动时快照的 env 覆盖 > 当前 agent 配置 > 默认值；只接受正的有限数字。 */
export function resolveHeartbeatMs(
  envOverrideMs: number | undefined,
  agentHeartbeatMs: number | undefined,
  defaultMs: number,
): number {
  for (const value of [envOverrideMs, agentHeartbeatMs, defaultMs]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return defaultMs;
}

/** 工具完成提示（✅ 步骤 N）只在工具耗时达到该值时发：短工具只留开始时的一条，避免每条命令都刷出两条消息。 */
const TOOL_END_NOTICE_MIN_MS = 10_000;

/** 工具从开始到结束的耗时是否值得再发一条完成提示。导出仅供单测。 */
export function shouldSendToolEnd(startedAt: number, endedAt: number): boolean {
  return endedAt - startedAt >= TOOL_END_NOTICE_MIN_MS;
}

/** 进度发送的额度/可见性决策（纯函数，导出仅供单测）；副作用留给 emitProgress 执行。 */
export type ProgressEmissionPlan =
  | { kind: "send"; countsBudget: boolean }
  | { kind: "pause" }
  | { kind: "skip" };

export function planProgressEmission(
  budget: { count: number; awaiting: boolean },
  limit: number,
  opts: { countBudget?: boolean; visible?: boolean } = {},
  /** 正在跑的任务数：每个都要留一条额度给它的结果，所以大脑自己可用的上限也跟着减。 */
  reserved: number = 0,
): ProgressEmissionPlan {
  if (budget.awaiting) return { kind: "skip" };
  const countsBudget = opts.countBudget !== false;
  const visible = opts.visible !== false;
  // 先减掉给任务预留的条数（至少留 2 条给大脑自己：进度提示下线 + 最终答案）
  const brainLimit = Math.max(2, limit - Math.max(0, Math.floor(reserved)));
  if (budget.count >= brainLimit - 2) {
    // 可见进度到线：发「接近上限」提示并进入等待；不可见的结构化 item 到线直接跳过——它失败时会回退成一条可见文本，不能挤掉留给最终答案的额度，也不该触发可见的暂停提示。
    return visible && countsBudget ? { kind: "pause" } : { kind: "skip" };
  }
  return { kind: "send", countsBudget };
}

/**
 * `任务：…` 派发成功后的追加说明：派发时若还有别的任务活着（running/waiting），补一句「会同时跑 + 怎么接着它说」。
 *
 * 2026-11-17 起 `任务：` 一律新建任务，不再「有活跃任务就追加」，所以两条同时跑会真实发生；
 * 这里只是教学入口（用户靠它学「#N 正文」与收件人写法），不阻止也不改变派发结果。没有其它任务时返回空串。
 * 句子里必须用真实编号：写成「#N」用户还得自己换算。
 */
export function parallelTaskHint(others: Array<{ id: number }>): string {
  if (others.length === 0) return "";
  const ids = others.map((t) => `#${t.id}`).join("、");
  const first = `#${others[0]?.id ?? ""}`;
  return `\n（${ids} 还在运行，这条会同时开始。要接着 ${first} 说就发「${first} 正文」，或者先发「${first}」把它设为收件人。）`;
}
