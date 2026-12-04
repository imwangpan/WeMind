import { describe, expect, it } from "vitest";

import { cmdUpgrade } from "./upgrade.js";

describe("wemind upgrade command", () => {
  it("prints usage", async () => {
    const help = await cmdUpgrade(["--help"]);
    expect(help).toContain("wemind upgrade");
    expect(help).toContain("--no-restart");
  });

  it("rejects unknown flags before touching npm", async () => {
    await expect(cmdUpgrade(["--wat"])).rejects.toThrow("不认识的参数");
  });

  it("rejects a missing --tag value", async () => {
    await expect(cmdUpgrade(["--tag"])).rejects.toThrow("--tag 缺少参数值");
  });
});
