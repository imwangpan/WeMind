import path from "node:path";

import { describe, expect, it } from "vitest";

import { resolveCliEntryPath } from "./cli-entry.js";

describe("resolveCliEntryPath（脱离当前进程的启动器不能直接跑 ts）", () => {
  it("源码入口映射到同包的 dist/cli.js", () => {
    const dist = path.resolve("repo", "packages", "wechat-daemon", "dist", "cli.js");
    for (const file of ["cli.ts", "cli.mts", "cli.cts", "cli.tsx"]) {
      const src = path.resolve("repo", "packages", "wechat-daemon", "src", file);
      expect(resolveCliEntryPath(src)).toBe(dist);
    }
  });

  it("已构建的 JS 与发布版路径原样保留", () => {
    expect(resolveCliEntryPath("/repo/app/dist/cli.js")).toBe("/repo/app/dist/cli.js");
    expect(resolveCliEntryPath("C:\\wemind\\cli.js")).toBe("C:\\wemind\\cli.js");
  });

  it("空参数返回空串，由调用方决定报错或回落", () => {
    expect(resolveCliEntryPath("")).toBe("");
    expect(resolveCliEntryPath(undefined)).toBe("");
  });
});
