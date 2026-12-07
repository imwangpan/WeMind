/**
 * 「daemon 自己要求重启」：`wemind_daemon_restart` 调到这里，等当前回合跑完再以专用退出码退出，
 * 由后台守护进程（wrapper）立刻重拉。
 *
 * 为什么不在 brain 里跑 `wemind stop && wemind start`：stop 会把 daemon、wrapper、brain、worker
 * 整棵树杀掉，而 brain 正是执行者自己——stop 一执行，后半截 `start` 就没人跑了，daemon 就这样停着
 * 等人手动拉起（2026-12-07 真实事故：21 分钟无进程在跑）。这里改成「daemon 自己体面退出 + wrapper 重拉」，
 * 执行者不参与杀自己，重启链路就断不了。
 *
 * 等回合跑完是必须的：回合在跑时直接退，用户拿不到这一轮的回复；等 idle 再退，最后一条消息已经发出去了。
 */
import { DAEMON_SELF_RESTART_EXIT_CODE } from "../../shared/process/exit-codes.js";

/** 检查回合是否结束的间隔。 */
export const SELF_RESTART_POLL_MS = 500;
/** 最多等这么久：agent 卡死时不能永远不退（此时按「这一轮会被打断」处理）。 */
export const SELF_RESTART_MAX_WAIT_MS = 120_000;

export type SelfRestartDeps = {
  /** 当前是否有回合在跑（有就等它结束再退）。 */
  isTurnActive: () => boolean;
  exit: (code: number) => void;
  log: (line: string) => void;
  /** 测试用：时钟与等待。 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

let scheduled = false;

/** 测试用：清掉「已排队」标记。 */
export function resetSelfRestartForTest(): void {
  scheduled = false;
}

/**
 * 排队一次自重启，立刻返回给调用方（控制 MCP 的工具答复）。
 * 重复调用是幂等的：第二次只回一句「已经在队列里」，不会再排一次。
 */
export function scheduleSelfRestart(deps: SelfRestartDeps): string {
  if (scheduled) return "✅ 已经在重启队列里：这一轮跑完就重启，再调一次不会排两条。";
  scheduled = true;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + SELF_RESTART_MAX_WAIT_MS;
  void (async () => {
    while (deps.isTurnActive() && now() < deadline) await sleep(SELF_RESTART_POLL_MS);
    const waited = deps.isTurnActive();
    deps.log(
      waited
        ? `自重启：回合 ${Math.round(SELF_RESTART_MAX_WAIT_MS / 1000)}s 还没结束，不再等（这一轮会被打断）→ exit ${DAEMON_SELF_RESTART_EXIT_CODE}`
        : `自重启：回合已结束 → exit ${DAEMON_SELF_RESTART_EXIT_CODE}（后台守护进程会立刻重拉）`,
    );
    deps.exit(DAEMON_SELF_RESTART_EXIT_CODE);
  })();
  return "✅ 已排队重启：这一轮跑完就重启（最多等 120 秒），后台守护进程会立刻把它启动回来。";
}
