import { describe, expect, it } from "vitest";

import { SensitiveAllowStore } from "./sensitive-allow.js";

describe("敏感文件临时放行窗口", () => {
  it("默认 2 分钟，窗口内生效、到期失效", () => {
    const store = new SensitiveAllowStore();
    const t0 = 1_000_000;
    const { until, minutes } = store.arm(undefined, t0);
    expect(minutes).toBe(2);
    expect(until).toBe(t0 + 2 * 60_000);
    expect(store.active(t0)).toBe(true);
    expect(store.active(until - 1)).toBe(true);
    expect(store.active(until)).toBe(false);
    expect(store.remainingMs(t0)).toBe(2 * 60_000);
    expect(store.remainingMs(until + 5)).toBe(0);
  });

  it("分钟数夹到 1–30", () => {
    const store = new SensitiveAllowStore();
    const t0 = 0;
    expect(store.arm(0, t0).minutes).toBe(1);
    expect(store.arm(-5, t0).minutes).toBe(1);
    expect(store.arm(99, t0).minutes).toBe(30);
    expect(store.arm(5, t0).minutes).toBe(5);
  });

  it("再次开启会覆盖旧窗口；不同实例互不影响", () => {
    const a = new SensitiveAllowStore();
    const b = new SensitiveAllowStore();
    const t0 = 10_000;
    a.arm(5, t0);
    const second = a.arm(1, t0 + 60_000);
    expect(second.until).toBe(t0 + 60_000 + 60_000);
    expect(a.active(t0 + 60_001)).toBe(true);
    expect(b.active(t0 + 60_001)).toBe(false);
  });
});

describe("待补发的敏感附件（先拦截、后放行）", () => {
  it("按用户隔离；取走后清空；同一路径去重", () => {
    const store = new SensitiveAllowStore();
    const t0 = 5_000;
    store.rememberPending("u1", [{ src: "file:///a/account.json", kind: "file" }], t0);
    store.rememberPending("u1", [{ src: "file:///a/account.json" }], t0 + 1);
    store.rememberPending("u2", [{ src: "file:///a/state.json" }], t0);

    expect(store.pendingCount("u1", t0 + 2)).toBe(1);
    expect(store.pendingCount("u2", t0 + 2)).toBe(1);

    const taken = store.takePending("u1", t0 + 2);
    expect(taken).toEqual([{ src: "file:///a/account.json", kind: "file" }]);
    expect(store.pendingCount("u1", t0 + 2)).toBe(0);
    // 另一个用户的队列不受影响
    expect(store.takePending("u2", t0 + 2)).toEqual([{ src: "file:///a/state.json" }]);
  });

  it("30 分钟后过期，不再补发", () => {
    const store = new SensitiveAllowStore();
    const t0 = 1_000;
    store.rememberPending("u1", [{ src: "file:///a/account.json" }], t0);
    expect(store.pendingCount("u1", t0 + 30 * 60_000)).toBe(1);
    expect(store.pendingCount("u1", t0 + 30 * 60_000 + 1)).toBe(0);
    expect(store.takePending("u1", t0 + 30 * 60_000 + 1)).toEqual([]);
  });

  it("每个用户最多留 20 条（丢最旧的）", () => {
    const store = new SensitiveAllowStore();
    const items = Array.from({ length: 25 }, (_, i) => ({ src: `file:///f/${i}.txt` }));
    store.rememberPending("u1", items.slice(0, 10), 1_000);
    store.rememberPending("u1", items.slice(10), 2_000);
    const taken = store.takePending("u1", 2_000);
    expect(taken).toHaveLength(20);
    expect(taken[0]?.src).toBe("file:///f/5.txt");
    expect(taken.at(-1)?.src).toBe("file:///f/24.txt");
  });

  it("不同实例的待补发队列互不影响", () => {
    const a = new SensitiveAllowStore();
    const b = new SensitiveAllowStore();
    a.rememberPending("u1", [{ src: "file:///a/account.json" }], 1_000);
    expect(a.pendingCount("u1", 1_000)).toBe(1);
    expect(b.pendingCount("u1", 1_000)).toBe(0);
  });
});
