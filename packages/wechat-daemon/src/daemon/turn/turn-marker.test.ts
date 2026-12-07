import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { clearTurnMarker, readTurnMarker, turnMarkerFile, writeTurnMarker } from "./turn-marker.js";

const dirs: string[] = [];
function tmpDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-turn-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("回合进行中标记", () => {
  it("写入后能读回 from / startedAt", () => {
    const dir = tmpDataDir();
    writeTurnMarker(dir, { from: "user-1", startedAt: "2026-12-07T07:01:30.000Z" });
    expect(readTurnMarker(dir)).toEqual({ from: "user-1", startedAt: "2026-12-07T07:01:30.000Z" });
  });

  it("没写过 / 文件坏了都当没有标记（不做提示，也不抛错）", () => {
    const dir = tmpDataDir();
    expect(readTurnMarker(dir)).toBeNull();
    fs.writeFileSync(turnMarkerFile(dir), "{半截", "utf-8");
    expect(readTurnMarker(dir)).toBeNull();
    fs.writeFileSync(turnMarkerFile(dir), JSON.stringify({ startedAt: "x" }), "utf-8");
    expect(readTurnMarker(dir)).toBeNull(); // 没有 from 的残片不算
  });

  it("清掉后读不到；重复清不抛错", () => {
    const dir = tmpDataDir();
    writeTurnMarker(dir, { from: "user-1", startedAt: "2026-12-07T07:01:30.000Z" });
    clearTurnMarker(dir);
    expect(readTurnMarker(dir)).toBeNull();
    expect(() => clearTurnMarker(dir)).not.toThrow();
  });

  it("目录不可用时写盘静默失败（不能反过来打断回合）", () => {
    expect(() =>
      writeTurnMarker("C:/wemind/definitely-missing-dir", { from: "u", startedAt: "" }),
    ).not.toThrow();
  });
});
