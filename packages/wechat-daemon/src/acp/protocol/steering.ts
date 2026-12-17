import { requestAcp, type AcpHost } from "./acp-connection.js";

/** agent 在 initialize 里自报的插话能力：`_meta.steering.supported`（ACP 扩展 `_session/steering`）。 */
export function steeringCapableOf(init: unknown): boolean {
  const meta = (init as { _meta?: { steering?: { supported?: unknown } } } | undefined)?._meta;
  return meta?.steering?.supported === true;
}

/** `_session/steering` 的处置结果。 */
export type SteerOutcome =
  | "injected" // 已插进正在跑的回合
  | "promptRequired" // 回合刚好结束：请调用方改走普通提问（入队）
  | "failed" // 发了但 agent 拒了/报错：入队
  | "unsupported" // 这个 agent 不支持：入队
  | "idle" // 当前没有回合在跑：入队
  | "no-session"; // 还没有会话：入队

export function steerOutcomeOf(res: unknown): "injected" | "promptRequired" | "failed" {
  const outcome = (res as { outcome?: unknown } | undefined)?.outcome;
  if (outcome === "injected") return "injected";
  if (outcome === "promptRequired") return "promptRequired";
  return "failed";
}

/**
 * 把一条新消息**插进正在跑的 ACP 回合**（不排队）。
 * 只应在调用方确认 agent 自报支持、会话存在且回合进行中时调用；网络/协议错误由调用方兜底入队。
 */
export async function steerAcpSession(
  host: AcpHost,
  sessionId: string,
  text: string,
  timeoutMs: number,
): Promise<"injected" | "promptRequired" | "failed"> {
  const res = await requestAcp(
    host,
    "_session/steering",
    {
      sessionId,
      prompt: [{ type: "text", text }],
      _meta: { steering: { idleBehavior: "promptRequired" } },
    },
    timeoutMs,
  );
  return steerOutcomeOf(res);
}
