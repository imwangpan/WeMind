#!/usr/bin/env node
/**
 * wemind —— 完整应用的命令行入口（bin）。
 * - 子命令 `daemon`：跑 daemon 本体（长轮询 + 大脑 + worker），通常由 pm2 调用，用户不直接用。
 * - 其余子命令（login/list/start/stop/task…）：交给 manage 派发。
 */
import { createLogger, describeError } from "@wemind/wechat-ilink-core";
import { cliHook } from "./cli/cli-dispatch.js";
import { runDaemon } from "./index.js";
import { runManage } from "./cli/manage.js";
import { runWatchdog } from "./cli/watchdog-runner.js";
import { runHubWatchdog } from "./control-mcp/hub/manager.js";
import { runApplyOrchestrator } from "./cli/apply-orchestrator.js";
import { preloadAgentAdapters } from "./agents/agent-adapter-loader.js";
const log = createLogger("wechat-daemon");
const watchdogLog = log.child("watchdog");
const cliLog = log.child("cli");

const argv = process.argv.slice(2);
const hook = cliHook(argv);

async function main(): Promise<unknown> {
  // daemon 的单实例守卫必须先于第三方 adapter 顶层代码执行：重复启动不应先跑插件再退出。
  if (hook === "daemon") return runDaemon();
  if (hook === "watchdog") return runWatchdog();
  if (hook === "hub-watchdog") return runHubWatchdog();
  // 独立更新编排进程（由系统计划任务/脱离进程启动）：不加载任何 adapter，升级后也不依赖旧进程继续跑。
  if (argv[0] === "_apply") {
    const id = argv[1];
    if (!id) throw new Error("用法: wemind _apply <更新编号>");
    return runApplyOrchestrator(id);
  }
  // ESM adapter 只能异步 import；在同步解析器看到定义前先把它们放进缓存。
  const preloaded = await preloadAgentAdapters();
  for (const problem of preloaded.problems) log.warn(problem);
  return runManage(argv);
}

main().catch((err: unknown) => {
  const target =
    hook === "watchdog" || hook === "hub-watchdog" ? watchdogLog : hook === "daemon" ? log : cliLog;
  // CLI 是给人看的：配置错/参数错只报一句，别把整段堆栈倒进微信终端。
  // daemon/watchdog 的崩溃仍要完整堆栈（后台事故靠日志定位）。
  const showStack =
    hook === "daemon" ||
    hook === "watchdog" ||
    hook === "hub-watchdog" ||
    !!process.env.WEMIND_DEBUG;
  target.error(
    "fatal:",
    showStack ? describeError(err, import.meta.url) : String((err as Error)?.message ?? err),
  );
  process.exit(1);
});
