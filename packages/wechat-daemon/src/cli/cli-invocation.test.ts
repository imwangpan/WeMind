import path from "node:path";

import { describe, expect, it } from "vitest";

import { cliCommand } from "./cli-invocation.js";

describe("cliCommand", () => {
  it("全局安装 / 空参数 → wemind", () => {
    expect(cliCommand("")).toBe("wemind");
    expect(cliCommand(undefined as unknown as string)).toBe("wemind");
  });

  it("源码运行 → node + 绝对路径；带空格时加引号", () => {
    const plain = path.resolve("/repo/packages/wechat-daemon/dist/cli.js");
    expect(cliCommand("/repo/packages/wechat-daemon/dist/cli.js")).toBe(`node ${plain}`);
    const spaced = path.resolve("/repo/work dir/cli.js");
    expect(cliCommand("/repo/work dir/cli.js")).toBe(`node "${spaced}"`);
  });

  it("node_modules 里的入口按 wemind 处理（npx/局部安装场景）", () => {
    expect(cliCommand(path.resolve("/repo/node_modules/wemind/dist/cli.js"))).toBe("wemind");
  });

  it("非 js 入口回显成绝对路径", () => {
    const bin = path.resolve("/opt/wemind/bin/wemind");
    expect(cliCommand("/opt/wemind/bin/wemind")).toBe(bin.includes(" ") ? `"${bin}"` : bin);
  });

  it("源码 .ts 入口提示成构建后的 dist/cli.js", () => {
    const dist = path.resolve("/repo/packages/wechat-daemon/dist/cli.js");
    expect(cliCommand("/repo/packages/wechat-daemon/src/cli.ts")).toBe(`node ${dist}`);
  });
});
