/**
 * 消息长轮询（`getupdates`）的等待时长——**一处定义，daemon 与 MCP 都用它**。
 *
 * 它只是「这一轮最多等多久」的客户端上限，不随请求发送：超时只会拿到空结果、游标保留，
 * 不会丢消息。所以调大没有正确性风险，只是重发频率变低、消息延迟不变（服务端推来就返回）。
 *
 * 统一的是**缺省值与夹取范围**，不是每次调用的等待时长：
 * - daemon 后台循环没人等它 → 用 `DEFAULT_LONGPOLL_MS`，若服务端哪天返回建议值就改用建议值；
 * - MCP 的 `get_messages` 是同步工具调用，调用方在等 → 用调用方传的 `timeout`（默认 10s），
 *   只按 `[MIN_LONGPOLL_MS, MAX_LONGPOLL_MS]` 夹取，不被缺省值绑架。
 */

/** 默认等待时长：35s（2026-12-09 从 25s 调大实测）。 */
export const DEFAULT_LONGPOLL_MS = 35_000;

/** 夹取下界：1s。 */
export const MIN_LONGPOLL_MS = 1_000;

/** 夹取上界：120s。再长没意义（超过两分钟的空等，说明该检查连接了）。 */
export const MAX_LONGPOLL_MS = 120_000;

/** 把任意输入夹进 `[MIN_LONGPOLL_MS, MAX_LONGPOLL_MS]`；非数字回落到缺省值。 */
export function clampLongpollMs(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_LONGPOLL_MS;
  return Math.min(MAX_LONGPOLL_MS, Math.max(MIN_LONGPOLL_MS, Math.round(ms)));
}

/**
 * 服务端返回的 `longpolling_timeout_ms`：合法（有限数字且在范围内）才采信，否则保留原值。
 * 越界的建议值不夹取、直接忽略——宁可按已知的 35s 走，也不让一个离谱的值把循环改坏。
 * 实测（2026-12-09）服务端**不返回**该字段，所以正常情况下它恒返回 `prev`。
 */
export function adoptSuggestedLongpoll(prev: number, suggested: number | undefined): number {
  if (typeof suggested !== "number" || !Number.isFinite(suggested)) return prev;
  if (suggested < MIN_LONGPOLL_MS || suggested > MAX_LONGPOLL_MS) return prev;
  return Math.round(suggested);
}
