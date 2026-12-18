import { describe, it, expect } from "vitest";

import { planProgressEmission, resolveHeartbeatMs } from "./turn-policy.js";

describe("resolveHeartbeatMs 优先级", () => {
  it("启动快照的 env 覆盖 > 当前 agent > 默认值", () => {
    expect(resolveHeartbeatMs(3_000, 60_000, 15_000)).toBe(3_000);
    expect(resolveHeartbeatMs(undefined, 60_000, 15_000)).toBe(60_000);
    expect(resolveHeartbeatMs(undefined, undefined, 15_000)).toBe(15_000);
  });

  it("无效值（0/负数/NaN）回落到下一档", () => {
    expect(resolveHeartbeatMs(0, 60_000, 15_000)).toBe(60_000);
    expect(resolveHeartbeatMs(Number.NaN, -1, 15_000)).toBe(15_000);
  });
});

/** 这四个断言钉的是「额度怎么分」：大脑 与 任务 共用同一条连发上限，每个进行中的任务先占一条。 */
describe("planProgressEmission 与任务预留", () => {
  const b = (count: number) => ({ count, awaiting: false });

  it("没有任务在跑：第 limit-2 条起发暂停提示（原逻辑不变）", () => {
    expect(planProgressEmission(b(7), 10)).toEqual({ kind: "send", countsBudget: true });
    expect(planProgressEmission(b(8), 10)).toEqual({ kind: "pause" });
  });

  it("有 2 个任务在跑：大脑自己的上限降到 8，第 6 条起就暂停", () => {
    expect(planProgressEmission(b(5), 10, {}, 2)).toEqual({ kind: "send", countsBudget: true });
    expect(planProgressEmission(b(6), 10, {}, 2)).toEqual({ kind: "pause" });
  });

  it("不可见的结构化进度到线只跳过，不发暂停提示", () => {
    expect(planProgressEmission(b(6), 10, { visible: false }, 2)).toEqual({ kind: "skip" });
  });

  it("预留多到把大脑压没时保底留 2 条（上限不为负，等价于立刻到线）", () => {
    expect(planProgressEmission(b(0), 10, {}, 20)).toEqual({ kind: "pause" });
  });

  it("等待补发（awaiting）时一律跳过", () => {
    expect(planProgressEmission({ count: 0, awaiting: true }, 10)).toEqual({ kind: "skip" });
  });
});
