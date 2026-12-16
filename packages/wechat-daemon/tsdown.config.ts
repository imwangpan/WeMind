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
  entry: ["src/cli.ts"],
  format: ["esm"],
  platform: "node",
  target: "node24",
  outDir,
  clean: true,
  // 未解析依赖（例如 core 没被内联）默认只是 warning + exit 0，产物会带裸包名 import；升级为硬失败。
  failOnWarn: true,
  // 输出 dist/cli.js（bin 指向它）；package.json 已 type:module，.js 即按 ESM 解析。
  outExtensions: () => ({ js: ".js" }),
  // CLI 是 bin 包，没有包 import 它的类型，不对外暴露类型，故关闭 dts。
  // 若未来要开 dts：JIT 源码包下需要单独的 tsconfig.dts.json（include core/src + rootDir 指到 packages/），否则 tsgo 报 dts file 未生成。
  dts: false,
  // 带 sourcemap 发布（dist/cli.js.map 一起进包）：产物是单文件，用户报错只有打包后的行号，没有 map 时排查要本地重打一次、再对照 //#region 段猜位置。
  // Node 默认不应用 sourcemap（运行时调用 setSourceMapsEnabled 也无效），所以由 core 的 describeError() 在错误出口读同目录的 .map 改写 stack；用户零配置，版本天然配对。
  sourcemap: true,
  // 只留 mappings、不内嵌源码原文：map 1.63MB → 441KB，tarball 756KB → 380KB（-50%）。
  // describeError() 只用 mappings（SourceMap.findOrigin），不读 sourcesContent；
  // 映射已用 dist 里的真实字符串抽样核对（"无已登记账号" → account-commands.ts:36 等）。
  outputOptions: { sourcemapExcludeSources: true },
  // 把内核内联进单一产物：发布 `wemind` 时无需单独发 @wemind/wechat-ilink-core。
  // uqr 也内联：它只有登录二维码用，但 tree-shake 后约 20KB，比让用户多装一个包更划算（qrcode 时代就是靠内联省掉了 29 个传递依赖）。
  deps: {
    alwaysBundle: ["@wemind/wechat-ilink-core", "uqr"],
  },
});
