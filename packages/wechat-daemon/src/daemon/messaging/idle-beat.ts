/**
 * 空闲心跳：长时间收不到消息时，周期性往 daemon.log 打一行，证明轮询循环还活着。
 *
 * 起因：2026-12-08 一条用户消息没到（服务端没投递），但 daemon.log 在那之前有 80 分钟
 * 一行都没有——事后无法区分「没人发消息」和「轮询卡死」。心跳只写日志，不进消息路径。
 */
export const IDLE_BEAT_DEFAULT_MS = 15 * 60_000;

/** 读 `WEMIND_POLL_HEARTBEAT_MIN`（分钟）；`0`、负数或非法值 = 关闭心跳。 */
export function idleBeatMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.WEMIND_POLL_HEARTBEAT_MIN;
  if (raw === undefined || raw.trim() === "") return IDLE_BEAT_DEFAULT_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.floor(minutes * 60_000);
}

export type IdleBeat = {
  /** 距上一次收到消息（或进程启动）的时长。 */
  idleMs: number;
  /** 本进程累计轮询次数。 */
  polls: number;
  /** 本进程累计收到的消息条数。 */
  recv: number;
  /** 当前游标（只取前 12 位，够定位是哪一段）。 */
  buf: string;
  lastMessageId: string;
  /** 本轮长轮询的等待上限（ms）：确认调大后的值真的生效，不用等用户发消息再猜。 */
  waitMs: number;
};

/** 一行心跳：`poll idle 15m: polls=36 recv=0 wait=35s buf=ChEI3gEQipq… last=7536…`。 */
export function formatIdleBeat(b: IdleBeat): string {
  const minutes = Math.max(1, Math.round(b.idleMs / 60_000));
  const buf = b.buf ? `${b.buf.slice(0, 12)}…` : "空";
  const wait = Math.round(b.waitMs / 1000);
  return `poll idle ${minutes}m: polls=${b.polls} recv=${b.recv} wait=${wait}s buf=${buf} last=${b.lastMessageId}`;
}
