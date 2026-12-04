import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { updateConfig } from "./config-edit.js";

const dirs: string[] = [];
function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-config-edit-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("updateConfig", () => {
  it("writes brain, wechat and home mode fields", () => {
    const dir = temp();
    const result = updateConfig(dir, {
      agent: "opencode",
      model: "opencode/zen",
      workerAgent: "codex",
      replyStyle: "concise",
      delegation: "off",
      homeMode: "managed",
    });
    expect(result.restartRequired).toBe(true);
    expect(result.config.brain).toEqual({
      agent: "opencode",
      model: "opencode/zen",
      workerAgent: "codex",
      workerModel: null,
    });
    expect(result.config.wechat).toEqual({ replyStyle: "concise", delegation: "off" });
    expect(result.config.homeMode).toBe("managed");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "brain.json"), "utf8"))).toMatchObject({
      agent: "opencode",
      model: "opencode/zen",
      worker: { agent: "codex" },
    });
  });

  it("does not require restart for wechat-only changes", () => {
    const dir = temp();
    const result = updateConfig(dir, { replyStyle: null, delegation: "auto" });
    expect(result.restartRequired).toBe(false);
    expect(result.config.wechat).toEqual({ replyStyle: null, delegation: "auto" });
  });

  it("rejects unknown fields and bad agent names", () => {
    const dir = temp();
    expect(() => updateConfig(dir, { shell: true })).toThrow(/不支持的配置项/);
    expect(() => updateConfig(dir, { agent: "bad agent" })).toThrow(/agent 只能/);
    expect(() => updateConfig(dir, { agent: "not-installed" })).toThrow(/没有找到 agent/);
    expect(() => updateConfig(dir, { model: "m" })).toThrow(/先指定 agent/);
  });

  it("clears worker and model", () => {
    const dir = temp();
    updateConfig(dir, { agent: "pi", model: "m", workerAgent: "codex" });
    const result = updateConfig(dir, { model: null, workerAgent: null });
    expect(result.config.brain).toEqual({
      agent: "pi",
      model: null,
      workerAgent: "pi",
      workerModel: null,
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "brain.json"), "utf8"))).toEqual({
      agent: "pi",
    });
  });
});
