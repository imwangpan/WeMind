import { describe, expect, it } from "vitest";

import {
  adoptSuggestedLongpoll,
  clampLongpollMs,
  DEFAULT_LONGPOLL_MS,
  MAX_LONGPOLL_MS,
  MIN_LONGPOLL_MS,
} from "./longpoll.js";

describe("长轮询等待时长", () => {
  it("缺省值就是 35s，且在夹取范围内", () => {
    expect(DEFAULT_LONGPOLL_MS).toBe(35_000);
    expect(clampLongpollMs(DEFAULT_LONGPOLL_MS)).toBe(DEFAULT_LONGPOLL_MS);
  });

  it("夹取：太小抬到下界、太大压到上界、非数字回缺省", () => {
    expect(clampLongpollMs(0)).toBe(MIN_LONGPOLL_MS);
    expect(clampLongpollMs(999_999)).toBe(MAX_LONGPOLL_MS);
    expect(clampLongpollMs(Number.NaN)).toBe(DEFAULT_LONGPOLL_MS);
    expect(clampLongpollMs(30_000.6)).toBe(30_001);
  });

  it("服务端建议值合法就采用", () => {
    expect(adoptSuggestedLongpoll(35_000, 20_000)).toBe(20_000);
    expect(adoptSuggestedLongpoll(35_000, MIN_LONGPOLL_MS)).toBe(MIN_LONGPOLL_MS);
    expect(adoptSuggestedLongpoll(35_000, MAX_LONGPOLL_MS)).toBe(MAX_LONGPOLL_MS);
  });

  it("没返回/无意义的值 → 保持原值（实测服务端不返回该字段）", () => {
    expect(adoptSuggestedLongpoll(35_000, undefined)).toBe(35_000);
    expect(adoptSuggestedLongpoll(35_000, Number.NaN)).toBe(35_000);
    expect(adoptSuggestedLongpoll(35_000, 0)).toBe(35_000);
    expect(adoptSuggestedLongpoll(35_000, 999_999)).toBe(35_000);
  });
});
