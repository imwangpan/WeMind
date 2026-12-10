import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

import { PendingPushStore } from "./pending-push-store.js";

/** 落盘队列只为一件事实服务：daemon 重启后，重启前没发出去的结果还得在队里，等下一条消息补发。钉死往返、抹掉、坏文件兜底。 */
describe("PendingPushStore", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "pending-store-"));

  it("入队后写盘，新实例读回来顺序与次数都不变", () => {
    const d = dir();
    const a = new PendingPushStore(d);
    a.push("u1", "任务 7 已完成");
    a.push("u1", "任务 8 失败", 2);
    a.push("u2", "回答");
    a.save();

    const b = new PendingPushStore(d);
    expect(b.load()).toBe(3);
    expect(b.peek("u1")).toEqual([
      { text: "任务 7 已完成", tries: 0 },
      { text: "任务 8 失败", tries: 2 },
    ]);
    expect(b.peek("u2")).toEqual([{ text: "回答", tries: 0 }]);
  });

  it("补发取走后重写文件：重启不会再重复补发", () => {
    const d = dir();
    const a = new PendingPushStore(d);
    a.push("u1", "A");
    a.push("u1", "B");
    a.save();
    expect(a.takeAndSave("u1", 1)).toEqual([{ text: "A", tries: 0 }]);

    const b = new PendingPushStore(d);
    expect(b.load()).toBe(1);
    expect(b.peek("u1")).toEqual([{ text: "B", tries: 0 }]);
  });

  it("队列空了就落成空 users，不留旧条目", () => {
    const d = dir();
    const a = new PendingPushStore(d);
    a.push("u1", "A");
    a.save();
    a.takeAndSave("u1");
    expect(JSON.parse(readFileSync(join(d, "pending-pushes.json"), "utf8"))).toEqual({
      version: 1,
      users: {},
    });
  });

  it("没有文件、文件坏了都当空队列，不影响启动", () => {
    const d = dir();
    expect(new PendingPushStore(d).load()).toBe(0);
    writeFileSync(join(d, "pending-pushes.json"), "{ 坏掉的 json", "utf8");
    expect(new PendingPushStore(d).load()).toBe(0);
  });

  it("落盘失败不抛（目录不存在也能 save）", () => {
    const d = dir();
    const s = new PendingPushStore(join(d, "deep", "nested"));
    expect(() => s.pushAndSave("u1", "A")).not.toThrow();
    expect(existsSync(join(d, "deep", "nested", "pending-pushes.json"))).toBe(true);
  });
});
