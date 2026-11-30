import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  outDir: "dist",
  clean: true,
  // core 没被内联时产物会带裸 @wemind/* import；发布后用户没有这个私有包，必须硬失败。
  failOnWarn: true,
  outExtensions: () => ({ js: ".js" }),
  dts: false,
  sourcemap: true,
  outputOptions: { sourcemapExcludeSources: true },
  deps: {
    alwaysBundle: ["@wemind/wechat-ilink-core"],
  },
});
