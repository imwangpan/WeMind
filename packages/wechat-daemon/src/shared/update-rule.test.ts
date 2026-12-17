import { describe, expect, it } from "vitest";

import { updateRuleHint } from "./update-rule.js";

describe("updateRuleHint", () => {
  it("包含安全更新命令和禁令，并使用传入的 CLI 调用前缀", () => {
    const hint = updateRuleHint("node /repo/dist/cli.js");
    expect(hint).toContain("## WeMind 更新规则");
    expect(hint).toContain("`node /repo/dist/cli.js rebuild`");
    expect(hint).toContain("`node /repo/dist/cli.js upgrade`");
    expect(hint).toContain("`node /repo/dist/cli.js stop`");
    expect(hint).toContain("`node /repo/dist/cli.js update-status`");
    expect(hint).toContain("不要直接运行 `npm run build` / tsdown 覆盖运行中的 `dist`");
    expect(hint).toContain("会连带杀掉你自己");
    expect(hint).toContain("`--force` / `--yes`");
  });

  it("默认使用 wemind 命令前缀", () => {
    expect(updateRuleHint()).toContain("`wemind rebuild`");
  });
});
