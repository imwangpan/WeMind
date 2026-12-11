/** 工具完成提示（✅ 步骤 N）只在工具耗时达到该值时发：短工具只留开始时的一条，避免每条命令都刷出两条消息。 */
const TOOL_END_NOTICE_MIN_MS = 10_000;

/** 工具从开始到结束的耗时是否值得再发一条完成提示。导出仅供单测。 */
export function shouldSendToolEnd(startedAt: number, endedAt: number): boolean {
  return endedAt - startedAt >= TOOL_END_NOTICE_MIN_MS;
}

/**
 * 哪些工具算「关键节点」、值得推一条进度（2026-12-11 起）。
 *
 * 判据是 ACP `tool_call` 事件自带的 `kind`，不猜工具名：跑命令（execute）、改/删文件（edit/write/delete/move）
 * 会影响外部世界，用户需要知道；读文件、搜索、抓网页、思考（read/search/fetch/think/other）只是过程，一律静默。
 * 这样一次 5 分钟回合从 16–25 条降到 4–5 条，不会再在第 8 条撞上微信连发上限。
 *
 * 刻意不给 WeMind 自己的工具（派任务、发消息）开白名单：它们本来就有自己的回执消息，多推一条只是重复。
 * 认出 `kind` 缺失/未知时按非关键处理（宁可少发，不可刷屏）。
 * 详见 docs/ai/已知坑.md「大脑进度提示」一节。
 */
export function isKeyToolKind(kind?: string): boolean {
  switch (kind) {
    case "execute":
    case "edit":
    case "write":
    case "delete":
    case "move":
      return true;
    default:
      return false;
  }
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
