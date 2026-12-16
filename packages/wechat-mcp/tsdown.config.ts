import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsdown";
import { assertSafeOutput } from "../../scripts/ensure-safe-output.mjs";

// 源码自更新用：先构建到隔离目录，确认成功后再由编排器替换 dist，避免边构建边被运行中的进程读取。
const outDir = process.env.WEMIND_TSDOWN_OUT_DIR?.trim() || "dist";
assertSafeOutput(
  outDir,
  process.env,
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), outDir),
);

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  outDir,
  clean: true,
  // 未解析依赖（例如 core 没被内联）默认只是 warning + exit 0，产物会带裸包名 import；升级为硬失败。
  failOnWarn: true,
  // 输出 dist/index.js（而非默认 .mjs）：package.json 已是 type:module，.js 即按 ESM 解析，这样 bin/main 等对 dist/index.js 的引用无需改动。
  outExtensions: () => ({ js: ".js" }),
  // 该包是可执行 MCP server（有 bin），没有包 import 它的类型，不对外暴露类型，故关闭 dts。
  // 若未来要开 dts：JIT 源码包下需要单独的 tsconfig.dts.json（include core/src + rootDir 指到 packages/），否则 tsgo 报 dts file 未生成。
  dts: false,
  // 与 @wemind/cli 对齐：单文件产物的报错只有打包后行号，带 sourcemap 才能映射回 .ts；prepack 守卫会检查 .map 随包。
  // Node 默认不应用 sourcemap（运行时调用 setSourceMapsEnabled 也无效），所以由 core 的 describeError() 在 fatal 出口读同目录的 .map 改写 stack；用户零配置，版本天然配对。
  sourcemap: true,
  // 与 @wemind/cli 同口径：map 只留 mappings，不内嵌源码原文（201KB → 47KB），映射结果不变。
  outputOptions: { sourcemapExcludeSources: true },
  // 把内核内联进单一产物：发布时无需单独发布 @wemind/wechat-ilink-core。
  // uqr 只有登录二维码用，tree-shake 后约 20KB，内联掉可以少让用户装一个包。
  // 其余运行时依赖（MCP SDK / zod）在 package.json 的 dependencies 中，tsdown 默认 external。
  deps: {
    alwaysBundle: ["@wemind/wechat-ilink-core", "uqr"],
  },
});
