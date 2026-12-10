/**
 * 上下文用量的公共形状与展示：ACP 的 `usage_update`（`acp-connection.ts`）、会话登记表（`sessions/registry-store.ts`）、
 * 任务表（`tasks/task-store.ts`）三处都要存同一个东西，所以形状只定义一次，避免两份结构悄悄漂移。
 *
 * `used` / `size` 都由 agent 自报：`size` 是上下文上限，`used` 是上限里已占用的 token。
 * 协议没有查询接口，所以它永远是「最后收到的那条帧」，`at` 就是这条帧的时间。
 */

export type Usage = { used: number; size: number; at: number };

/**
 * 校验一份用量：字段缺失/非有限数/上限为 0 一律视为没有。
 * 宁可显示「尚未统计」，也不显示 `0/0` 这种假数据。
 */
export function usageOf(used: unknown, size: unknown, at: number = Date.now()): Usage | null {
  if (typeof used !== "number" || typeof size !== "number") return null;
  if (!Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) return null;
  return { used, size, at: Number.isFinite(at) && at > 0 ? at : Date.now() };
}

/** 单个数字：不足一千照原样，千位用 k、百万位用 M（两万以下不进位，免得让人以为精确到个位）。 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return String(Math.round(n));
  const trim = (v: number): string => v.toFixed(1).replace(/\.0$/, "");
  if (n < 1_000_000) return `${trim(n / 1000)}k`;
  return `${trim(n / 1_000_000)}M`;
}

/** 表格/对话里的统一写法：`45k/200k`；没有记录 → `—`。 */
export function formatUsage(u?: Usage | null): string {
  return u ? `${formatTokens(u.used)}/${formatTokens(u.size)}` : "—";
}
