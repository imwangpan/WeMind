import { describe, expect, it } from "vitest";

import {
  ancestorPids,
  parseLinuxStat,
  parsePsProcessTable,
  parseWindowsProcessTable,
  walkAncestors,
} from "./process-tree.js";

describe("process-tree", () => {
  it("walks parent chain with cycle and missing-parent guards", () => {
    const parents = new Map<number, number>([
      [30, 20],
      [20, 10],
      [10, 0],
    ]);
    expect(walkAncestors(30, parents)).toEqual([20, 10]);
    expect(walkAncestors(30, parents, 1)).toEqual([20]);
    expect(walkAncestors(99, parents)).toEqual([]);

    const cyclic = new Map<number, number>([
      [1, 2],
      [2, 1],
    ]);
    expect(walkAncestors(1, cyclic)).toEqual([2]);
  });

  it("parses Windows CIM process table output", () => {
    const map = parseWindowsProcessTable(
      ["noise line", "WEMIND|10|4", "WEMIND|20|10", "WEMIND|broken", "WEMIND|0|10"].join("\r\n"),
    );
    expect(map.get(10)).toBe(4);
    expect(map.get(20)).toBe(10);
    expect(map.size).toBe(2);
  });

  it("parses ps process table output", () => {
    const map = parsePsProcessTable("  10     1\n 20 10\ninvalid line\n");
    expect(map.get(10)).toBe(1);
    expect(map.get(20)).toBe(10);
    expect(map.size).toBe(2);
  });

  it("parses Linux stat even when comm contains spaces and parentheses", () => {
    const raw = "4321 (my (odd) worker) S 321 4321 4321 0 -1 4194304";
    expect(parseLinuxStat(4321, raw)).toBe(321);
    expect(parseLinuxStat(4321, "broken")).toBeNull();
  });

  it("finds the real direct parent of this process", () => {
    // 调用链里直接父进程一定存在；底层查询在 Windows/Linux/macOS 都应能返回它。
    if (process.ppid > 0) {
      expect(ancestorPids(process.pid)).toContain(process.ppid);
    }
  });
});
