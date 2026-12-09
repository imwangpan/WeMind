import { describe, expect, it } from "vitest";
import { IDLE_BEAT_DEFAULT_MS, formatIdleBeat, idleBeatMsFromEnv } from "./idle-beat.js";

describe("idleBeatMsFromEnv", () => {
  it("没配就用默认 15 分钟", () => {
    expect(idleBeatMsFromEnv({})).toBe(IDLE_BEAT_DEFAULT_MS);
    expect(idleBeatMsFromEnv({ WEMIND_POLL_HEARTBEAT_MIN: "  " })).toBe(IDLE_BEAT_DEFAULT_MS);
  });

  it("按分钟读，0/负数/非法值关闭心跳", () => {
    expect(idleBeatMsFromEnv({ WEMIND_POLL_HEARTBEAT_MIN: "5" })).toBe(5 * 60_000);
    expect(idleBeatMsFromEnv({ WEMIND_POLL_HEARTBEAT_MIN: "0" })).toBe(0);
    expect(idleBeatMsFromEnv({ WEMIND_POLL_HEARTBEAT_MIN: "-3" })).toBe(0);
    expect(idleBeatMsFromEnv({ WEMIND_POLL_HEARTBEAT_MIN: "abc" })).toBe(0);
  });
});

describe("formatIdleBeat", () => {
  it("拼出一行可 grep 的心跳", () => {
    expect(
      formatIdleBeat({
        idleMs: 15 * 60_000,
        polls: 36,
        recv: 0,
        buf: "ChEI3gEQipqKsaU0GOr4m",
        lastMessageId: "7536079785475415560",
        waitMs: 35_000,
      }),
    ).toBe("poll idle 15m: polls=36 recv=0 wait=35s buf=ChEI3gEQipqK… last=7536079785475415560");
  });

  it("游标为空、空闲不足一分钟也能读", () => {
    expect(
      formatIdleBeat({
        idleMs: 20_000,
        polls: 1,
        recv: 0,
        buf: "",
        lastMessageId: "0",
        waitMs: 35_000,
      }),
    ).toBe("poll idle 1m: polls=1 recv=0 wait=35s buf=空 last=0");
  });
});
