import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { cmdTui } from "./cli-tui.js";

const cleanups: string[] = [];
const oldCache = process.env.WEMIND_TUI_CACHE;

function tempCache(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-tui-cli-"));
  cleanups.push(dir);
  process.env.WEMIND_TUI_CACHE = dir;
  return dir;
}

afterEach(() => {
  if (oldCache === undefined) delete process.env.WEMIND_TUI_CACHE;
  else process.env.WEMIND_TUI_CACHE = oldCache;
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("wemind tui command", () => {
  it("prints usage", async () => {
    expect(await cmdTui(["--help"])).toContain("wemind tui install");
  });

  it("reports an empty cache", async () => {
    tempCache();
    expect(await cmdTui(["status"])).toContain("还没有安装 TUI");
  });

  it("does nothing on postinstall when TUI was never installed", async () => {
    tempCache();
    expect(await cmdTui(["--auto-upgrade"])).toBe("");
  });

  it("rejects an invalid prune keep", async () => {
    tempCache();
    await expect(cmdTui(["prune", "--keep", "0"])).rejects.toThrow("--keep 必须是大于 0 的整数");
  });

  it("rejects a missing flag value", async () => {
    tempCache();
    await expect(cmdTui(["install", "--from-file"])).rejects.toThrow("--from-file 缺少参数值");
  });
});
