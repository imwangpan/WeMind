import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { writeFileAtomic } from "./atomic-write.js";

const dirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-atomic-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  it("自动建目录、原子覆盖已有文件，且不留下临时文件", () => {
    const dir = tmpDir();
    const file = path.join(dir, "nested", "data.json");

    writeFileAtomic(file, "first");
    writeFileAtomic(file, "second");

    expect(fs.readFileSync(file, "utf8")).toBe("second");
    expect(fs.readdirSync(path.dirname(file))).toEqual(["data.json"]);
  });

  it("rename 失败时清掉临时文件并保留原文件", () => {
    const dir = tmpDir();
    const file = path.join(dir, "data.json");
    writeFileAtomic(file, "old");
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("rename boom");
    });
    try {
      expect(() => writeFileAtomic(file, "new")).toThrow("rename boom");
    } finally {
      rename.mockRestore();
    }
    expect(fs.readFileSync(file, "utf8")).toBe("old");
    expect(fs.readdirSync(dir)).toEqual(["data.json"]);
  });

  it("写入失败时不留临时文件", () => {
    const dir = tmpDir();
    const file = path.join(dir, "data.json");
    const write = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error("write boom");
    });
    try {
      expect(() => writeFileAtomic(file, "x")).toThrow("write boom");
    } finally {
      write.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("写到一半失败（已落临时文件）时也清掉临时文件", () => {
    const dir = tmpDir();
    const file = path.join(dir, "data.json");
    const realWrite = fs.writeFileSync.bind(fs);
    const write = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((target, data) => {
      realWrite(target, data);
      throw new Error("partial write boom");
    });
    try {
      expect(() => writeFileAtomic(file, "x")).toThrow("partial write boom");
    } finally {
      write.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
