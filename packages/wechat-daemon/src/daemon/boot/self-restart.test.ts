import { afterEach, describe, expect, it, vi } from "vitest";
import { DAEMON_SELF_RESTART_EXIT_CODE } from "../../shared/process/exit-codes.js";
import {
  SELF_RESTART_MAX_WAIT_MS,
  SELF_RESTART_POLL_MS,
  resetSelfRestartForTest,
  scheduleSelfRestart,
} from "./self-restart.js";

afterEach(() => resetSelfRestartForTest());

function harness(activeFor: number, opts: { sleepsUntilDeadline?: boolean } = {}) {
  const exits: number[] = [];
  const logs: string[] = [];
  let clock = 0;
  let active = activeFor;
  const deps = {
    isTurnActive: () => {
      if (opts.sleepsUntilDeadline) return true;
      return active > 0;
    },
    exit: (code: number) => void exits.push(code),
    log: (line: string) => void logs.push(line),
    now: () => clock,
    sleep: async () => {
      clock += SELF_RESTART_POLL_MS;
      if (active > 0) active -= 1;
    },
  };
  return { deps, exits, logs };
}

describe("scheduleSelfRestart", () => {
  it("回合空闲时立刻排队，退出码是 76 且文案说明守护进程会重拉", async () => {
    const { deps, exits, logs } = harness(0);
    const ack = scheduleSelfRestart(deps);
    expect(ack).toContain("已排队重启");
    await vi.waitFor(() => expect(exits).toEqual([DAEMON_SELF_RESTART_EXIT_CODE]));
    expect(exits[0]).toBe(DAEMON_SELF_RESTART_EXIT_CODE);
    expect(logs[0]).toContain("回合已结束");
  });

  it("回合在跑就等它跑完再退，不切断正在生成的回复", async () => {
    const { deps, exits, logs } = harness(3);
    scheduleSelfRestart(deps);
    await vi.waitFor(() => expect(exits).toHaveLength(1));
    // 空转 3 次才 idle，deadline 远未到：走的是「回合已结束」那条，不是被打断那条
    expect(logs[0]).toContain("回合已结束");
  });

  it("回合一直不结束就等到上限再退，并记明这一轮会被打断", async () => {
    const { deps, exits, logs } = harness(0, { sleepsUntilDeadline: true });
    scheduleSelfRestart(deps);
    await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: 5000 });
    expect(logs[0]).toContain("不再等");
    expect(logs[0]).toContain("这一轮会被打断");
    expect(SELF_RESTART_MAX_WAIT_MS / SELF_RESTART_POLL_MS).toBeGreaterThan(0);
  });

  it("重复调用幂等：只排一条，不会退两次", async () => {
    const { deps, exits } = harness(1);
    const first = scheduleSelfRestart(deps);
    const second = scheduleSelfRestart(deps);
    expect(second).toContain("已经在重启队列里");
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(exits).toHaveLength(1));
  });
});
