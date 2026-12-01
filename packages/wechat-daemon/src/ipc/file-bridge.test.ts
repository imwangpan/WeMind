import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  atomicWriteJson,
  awaitBridgeResponse,
  clearBridgeDirs,
  isSafeFileId,
  newBridgeId,
  pruneBridgeResponses,
  readJsonDir,
  writeBridgeResponse,
} from "./file-bridge.js";

/**
 * 文件通道原语是两套桥（控制桥/任务收件箱）共用的地基，这里钉四件事：
 * id 不能逃出目录、写不能留半截、坏文件不能抛、清理不能误删新文件或非 json。
 */
let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-file-bridge-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const names = (p: string) => (fs.existsSync(p) ? fs.readdirSync(p).sort() : []);

describe("isSafeFileId / newBridgeId", () => {
  it("只接受安全字符，拒绝路径穿越与盘符", () => {
    for (const good of ["x1", "a.b_c-d", newBridgeId()]) expect(isSafeFileId(good)).toBe(true);
    for (const bad of ["../escape", "a/b", "C:\\x", "x:y", "..", "a b", ""])
      expect(isSafeFileId(bad)).toBe(false);
  });

  it("编号带时间戳前缀（文件名排序即时间序），同毫秒也不撞", () => {
    const a = newBridgeId(1234);
    const b = newBridgeId(1234);
    expect(a.startsWith("1234-")).toBe(true);
    expect(a).not.toBe(b);
  });
});

describe("atomicWriteJson", () => {
  it("写完整 JSON，目录自建，不留 .tmp", () => {
    const fp = path.join(dir, "nested", "a.json");
    atomicWriteJson(fp, { ok: true });
    expect(JSON.parse(fs.readFileSync(fp, "utf-8"))).toEqual({ ok: true });
    expect(names(path.dirname(fp))).toEqual(["a.json"]);
  });

  it("写失败不留半截文件（父路径是文件 → mkdir 失败）", () => {
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "占位", "utf-8");
    expect(() => atomicWriteJson(path.join(blocker, "x.json"), { a: 1 })).toThrow();
    expect(names(dir)).toEqual(["blocker"]);
  });

  it("序列化失败也不留 .tmp（循环引用）", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => atomicWriteJson(path.join(dir, "x.json"), circular)).toThrow();
    expect(names(dir)).toEqual([]);
  });
});

describe("readJsonDir", () => {
  it("按文件名排序；坏 JSON 给 null；只读 *.json", () => {
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ id: "b" }));
    fs.writeFileSync(path.join(dir, "a.json"), JSON.stringify({ id: "a" }));
    fs.writeFileSync(path.join(dir, "bad.json"), "{ 不是 JSON");
    fs.writeFileSync(path.join(dir, "note.txt"), "忽略");
    expect(readJsonDir<{ id: string }>(dir)).toEqual([
      { file: "a.json", value: { id: "a" } },
      { file: "b.json", value: { id: "b" } },
      { file: "bad.json", value: null },
    ]);
    expect(readJsonDir(path.join(dir, "没这个目录"))).toEqual([]);
  });
});

describe("writeBridgeResponse / awaitBridgeResponse", () => {
  it("应答往返；不安全 id 静默不写", () => {
    writeBridgeResponse(dir, "r1", { ok: true });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "r1.json"), "utf-8"))).toEqual({
      ok: true,
    });
    writeBridgeResponse(dir, "../evil", { ok: true });
    writeBridgeResponse(dir, "C:evil", { ok: true });
    expect(fs.existsSync(path.join(path.dirname(dir), "evil.json"))).toBe(false);
    expect(names(dir)).toEqual(["r1.json"]);
  });

  it("已有应答立即返回并读后删除；超时返回 null", async () => {
    writeBridgeResponse(dir, "r2", { ok: false });
    expect(await awaitBridgeResponse(dir, "r2", 500, 10)).toEqual({ ok: false });
    expect(names(dir)).toEqual([]);
    const t0 = Date.now();
    expect(await awaitBridgeResponse(dir, "never", 60, 10)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("不安全 id 立即返回 null，不读目录外", async () => {
    const t0 = Date.now();
    expect(await awaitBridgeResponse(dir, "../evil", 1000, 10)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(300);
  });
});

describe("clearBridgeDirs / pruneBridgeResponses", () => {
  it("清空并重建两个目录", () => {
    const a = path.join(dir, "in");
    const b = path.join(dir, "out");
    fs.mkdirSync(a, { recursive: true });
    fs.mkdirSync(b, { recursive: true });
    fs.writeFileSync(path.join(a, "old.json"), "{}");
    fs.writeFileSync(path.join(b, "old.json"), "{}");
    clearBridgeDirs([a, b]);
    expect(names(a)).toEqual([]);
    expect(names(b)).toEqual([]);
  });

  it("只清超过保留期的 *.json：不碰新应答、.tmp 与凭据", () => {
    writeBridgeResponse(dir, "old", { id: "old" });
    writeBridgeResponse(dir, "fresh", { id: "fresh" });
    fs.writeFileSync(path.join(dir, "old.json.tmp"), "半截");
    fs.writeFileSync(path.join(dir, ".bridge"), "{}");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(path.join(dir, "old.json"), old, old);
    fs.utimesSync(path.join(dir, "old.json.tmp"), old, old);

    expect(pruneBridgeResponses(dir, 3_600_000)).toBe(1);
    expect(names(dir)).toEqual([".bridge", "fresh.json", "old.json.tmp"]);
  });
});
