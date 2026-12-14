import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_BYTES,
  MIN_MAX_BYTES,
  describePrune,
  describeRetention,
  historySizeBytes,
  normalizeRetention,
  planPrune,
  pruneNow,
} from "./retention.js";
import { HistoryStore, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];
const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function open(): { s: HistoryStore; db: string } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-retention-"));
  dirs.push(d);
  const db = historyDbPath(d);
  const s = new HistoryStore(db, NOW);
  stores.push(s);
  return { s, db };
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function addTurn(s: HistoryStore, startedAt: number, text = "你好"): number {
  const sid = s.ensureUnboundSession("u1", startedAt);
  const id = s.insertTurn({
    sessionId: sid,
    userId: "u1",
    kind: "brain",
    agent: "brain",
    status: "ok",
    inputText: text,
    startedAt,
  });
  s.finalizeTurn(id, { status: "ok", sentText: "在", endedAt: startedAt + 1 });
  return id;
}

describe("normalizeRetention", () => {
  it("默认 7 天、250MB、开启", () => {
    expect(normalizeRetention({})).toEqual({
      enabled: true,
      days: 7,
      maxBytes: DEFAULT_MAX_BYTES,
    });
  });

  it("天数只接受 3/7/14/30/0，其余退回 7", () => {
    for (const d of [3, 7, 14, 30, 0]) expect(normalizeRetention({ days: d }).days).toBe(d);
    expect(normalizeRetention({ days: 5 }).days).toBe(7);
    expect(normalizeRetention({ days: -1 }).days).toBe(7);
    expect(normalizeRetention({ days: Number.NaN }).days).toBe(7);
  });

  it("体积 0 表示不限；小于 1MB 的会被抬到 1MB；非法值退回默认", () => {
    expect(normalizeRetention({ maxBytes: 0 }).maxBytes).toBe(0);
    expect(normalizeRetention({ maxBytes: 1000 }).maxBytes).toBe(MIN_MAX_BYTES);
    expect(normalizeRetention({ maxBytes: 5 * 1024 * 1024 }).maxBytes).toBe(5 * 1024 * 1024);
    expect(normalizeRetention({ maxBytes: Number.NaN }).maxBytes).toBe(DEFAULT_MAX_BYTES);
    expect(normalizeRetention({ enabled: false }).enabled).toBe(false);
    expect(normalizeRetention({ enabled: "yes" as never }).enabled).toBe(false);
  });
});

describe("describeRetention / describePrune", () => {
  it("三要素都能看懂", () => {
    expect(
      describeRetention({
        enabled: true,
        days: 7,
        maxBytes: DEFAULT_MAX_BYTES,
      }),
    ).toBe("记录已开启 · 保留 7 天 · 上限 250MB");
    expect(describeRetention({ enabled: false, days: 0, maxBytes: 0 })).toBe(
      "记录已关闭 · 永久 · 不限体积",
    );
  });

  it("没删东西时明确说无需清理", () => {
    expect(
      describePrune({
        expiredTurns: 0,
        sizeTurns: 0,
        turnsDeleted: 0,
        bytesBefore: 0,
        bytesAfter: 1024,
        cannotFit: false,
      }),
    ).toContain("无需清理");
    expect(
      describePrune({
        expiredTurns: 3,
        sizeTurns: 0,
        turnsDeleted: 3,
        bytesBefore: 2 * 1024 * 1024,
        bytesAfter: 1024 * 1024,
        cannotFit: false,
      }),
    ).toContain("过期 3 轮");
    expect(
      describePrune({
        expiredTurns: 0,
        sizeTurns: 1,
        turnsDeleted: 1,
        bytesBefore: 0,
        bytesAfter: 0,
        cannotFit: true,
      }),
    ).toContain("请调大体积上限");
  });
});

describe("planPrune", () => {
  it("只统计不删除", () => {
    const { s } = open();
    addTurn(s, NOW - 30 * DAY);
    addTurn(s, NOW - 1 * DAY);
    const plan = planPrune(s, { days: 7 }, NOW);
    expect(plan.expiredTurns).toBe(1);
    expect(plan.cutoffMs).toBe(NOW - 7 * DAY);
    expect(s.countTurns()).toBe(2);
  });

  it("永久保留时没有截止时间", () => {
    const { s } = open();
    addTurn(s, NOW - 400 * DAY);
    const plan = planPrune(s, { days: 0 }, NOW);
    expect(plan.cutoffMs).toBeUndefined();
    expect(plan.expiredTurns).toBe(0);
  });

  it("超体积时给出待删估算", () => {
    const { s } = open();
    for (let i = 0; i < 20; i++) addTurn(s, NOW - i * 1000);
    const plan = planPrune(s, { days: 0, maxBytes: MIN_MAX_BYTES }, NOW);
    expect(plan.overBy).toBeGreaterThanOrEqual(0);
    expect(plan.estimatedSizeTurns).toBeGreaterThanOrEqual(0);
    expect(plan.estimatedSizeTurns).toBeLessThanOrEqual(20);
  });
});

describe("pruneNow", () => {
  it("按天数删掉过期回合，保留窗口内的", () => {
    const { s } = open();
    addTurn(s, NOW - 10 * DAY);
    addTurn(s, NOW - 2 * DAY);
    const r = pruneNow(s, { days: 3 }, NOW);
    expect(r.expiredTurns).toBe(1);
    expect(s.countTurns()).toBe(1);
    expect(fs.existsSync(s.path)).toBe(true);
  });

  it("按体积从最旧删到上限内", () => {
    const { s } = open();
    const big = "长".repeat(20_000);
    for (let i = 0; i < 80; i++) addTurn(s, NOW - (80 - i) * 1000, big);
    const before = historySizeBytes(s.path);
    expect(before).toBeGreaterThan(MIN_MAX_BYTES);
    const r = pruneNow(s, { days: 0, maxBytes: MIN_MAX_BYTES }, NOW);
    expect(r.turnsDeleted).toBeGreaterThan(0);
    expect(r.bytesAfter).toBeLessThanOrEqual(r.bytesBefore);
    // 批次上限是 200，这里 80 条一轮就删完了：要么已低于上限，要么库已清空。
    expect(r.bytesAfter <= MIN_MAX_BYTES || s.countTurns() === 0).toBe(true);
    expect(r.cannotFit).toBe(false);
  });

  it("永久 + 不限体积 = 什么都不删", () => {
    const { s } = open();
    for (let i = 0; i < 5; i++) addTurn(s, NOW - i * DAY);
    const r = pruneNow(s, { days: 0, maxBytes: 0 }, NOW);
    expect(r.turnsDeleted).toBe(0);
    expect(s.countTurns()).toBe(5);
  });
});
