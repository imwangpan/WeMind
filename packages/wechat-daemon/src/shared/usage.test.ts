import { describe, expect, it } from "vitest";

import { formatTokens, formatUsage, usageOf } from "./usage.js";

describe("用量数字格式", () => {
  it("不足一千照原样，千位 k，百万位 M", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(850)).toBe("850");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1k");
    expect(formatTokens(12_300)).toBe("12.3k");
    expect(formatTokens(45_000)).toBe("45k");
    expect(formatTokens(200_000)).toBe("200k");
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(1_200_000)).toBe("1.2M");
  });

  it("已用与上限用同一个写法，没有记录就显示 —", () => {
    expect(formatUsage({ used: 45_000, size: 200_000, at: 1 })).toBe("45k/200k");
    expect(formatUsage({ used: 850, size: 128_000, at: 1 })).toBe("850/128k");
    expect(formatUsage({ used: 0, size: 8_000, at: 1 })).toBe("0/8k");
    expect(formatUsage(undefined)).toBe("—");
    expect(formatUsage(null)).toBe("—");
  });
});

describe("用量校验", () => {
  it("接受上限大于 0 的有限数", () => {
    expect(usageOf(0, 1000)).toMatchObject({ used: 0, size: 1000 });
    expect(usageOf(45_000, 200_000, 123)).toEqual({ used: 45_000, size: 200_000, at: 123 });
  });

  it("字段缺失/类型不对/上限为 0 一律当没有", () => {
    for (const [used, size] of [
      [undefined, 1000],
      [1, undefined],
      ["1", 10],
      [-1, 10],
      [1, 0],
      [1, Number.NaN],
      [Infinity, 10],
    ] as const) {
      expect(usageOf(used, size)).toBeNull();
    }
  });

  it("时间戳缺失时补当前时间", () => {
    expect(usageOf(1, 10, 0)!.at).toBeGreaterThan(0);
  });
});
