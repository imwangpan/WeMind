import { describe, expect, it } from "vitest";

import { cmdTui } from "./cli-tui.js";

describe("wemind tui command", () => {
  it("prints usage", async () => {
    const help = await cmdTui(["--help"]);
    expect(help).toContain("wemind tui install");
    expect(help).toContain("wemind tui uninstall");
    expect(help).not.toContain("prune");
  });

  it("rejects an unknown subcommand before touching npm", async () => {
    await expect(cmdTui(["wat"])).rejects.toThrow("未知的 tui 子命令");
  });

  it("rejects a missing --from-file", async () => {
    await expect(cmdTui(["install", "--from-file"])).rejects.toThrow("--from-file 缺少参数值");
  });

  it("rejects extra status arguments", async () => {
    await expect(cmdTui(["status", "x"])).rejects.toThrow("不认识的参数");
  });
});
