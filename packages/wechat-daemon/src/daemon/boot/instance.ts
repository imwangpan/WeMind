import fs from "node:fs";
import path from "node:path";
import { describeError, loadAccount, DATA_DIR, addAllowFromAsync } from "@wemind/wechat-ilink-core";
import { agentProblem, BRAIN_CONFIG_EXIT_CODE } from "../../agents/brain-agents.js";
import {
  brokenAgentDefinitionMessage,
  findAgentDefinitionSource,
  getAgentRegistry,
} from "../../agents/agent-registry.js";
import { preloadAgentAdapters } from "../../agents/agent-adapter-loader.js";
import { loadBrainConfig } from "../../agents/brain-config.js";
import { getAgent, seedSlots } from "../../agents/agent-slot.js";
import { writeBrainState } from "../../agents/brain-state.js";
import { CLI_PID_MARKERS, findOtherOurProcess } from "../../shared/process/proc-identity.js";
import { DAEMON_ALREADY_RUNNING_EXIT_CODE } from "../../cli/watchdog-runner.js";
import { killAll as killWorkerPool } from "../../tasks/worker-pool.js";
import { log } from "./context.js";

export type CleanupEvent = "exit" | "SIGINT" | "SIGTERM";

export type DaemonCleanupDeps = {
  unlink?: (file: string) => void;
  killAll?: () => void;
  on?: (event: CleanupEvent, handler: () => void) => void;
  exit?: (code: number) => void;
  beforeExit?: () => Promise<void> | void;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
};

/**
 * 退出前要说一声（正在跑的回合会被打断）：boot 后期才有 sends，所以钩子挂在这里，
 * 不塞进 prepareBoot 的参数里。
 */
let beforeExitHook: (() => Promise<void> | void) | null = null;

export function setDaemonBeforeExit(fn: (() => Promise<void> | void) | null): void {
  beforeExitHook = fn;
}

/** 通知最多等这么久：停机不能被「发消息」卡住（信号通道本来就不保证送达）。 */
const BEFORE_EXIT_TIMEOUT_MS = 4000;

/**
 * daemon 退出时清 pid 并收掉 worker 池。
 *
 * Windows 上 ACP 子进程不会随父进程退出；漏掉这一步会在崩溃、watchdog 重拉、
 * 常驻循环 fatal exit 时留下一堆占着会话的孤儿进程。`exit` 处理器负责所有
 * `process.exit()` 路径，SIGINT/SIGTERM 再显式补一次（信号默认不会触发 `exit`）。
 */
export function registerDaemonCleanup(pidFile: string, deps: DaemonCleanupDeps = {}): () => void {
  const unlink = deps.unlink ?? ((file: string) => fs.unlinkSync(file));
  const killAll = deps.killAll ?? killWorkerPool;
  const on =
    deps.on ??
    ((event, handler) => {
      if (event === "exit") process.on("exit", handler);
      else process.on(event, handler);
    });
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const beforeExit = deps.beforeExit ?? (() => beforeExitHook?.());
  const clearTimer =
    deps.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));
  let cleaned = false;
  let stopping = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      unlink(pidFile);
    } catch {
      /* 文件已删/无权限：退出路径上尽力而为 */
    }
    try {
      killAll();
    } catch (e) {
      log.warn("cleanup worker pool failed:", describeError(e, import.meta.url));
    }
  };
  on("exit", cleanup);
  /** 信号退出：先让用户知道这轮要断，再清理退出；通知失败/超时都不拦着退出。 */
  const stopOnSignal = (): void => {
    if (stopping) return;
    stopping = true;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      clearTimer(timer);
      cleanup();
      exit(0);
    };
    const timer = setTimeout(finish, BEFORE_EXIT_TIMEOUT_MS);
    timer.unref?.();
    void Promise.resolve()
      .then(() => beforeExit())
      .catch((e) => log.warn("退出前通知失败:", describeError(e, import.meta.url)))
      .then(finish, finish);
  };
  on("SIGINT", stopOnSignal);
  on("SIGTERM", stopOnSignal);
  return cleanup;
}

function readPidFile(file: string): number | null {
  try {
    const n = Number.parseInt(fs.readFileSync(file, "utf-8").trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export async function prepareBoot(): Promise<{
  account: NonNullable<ReturnType<typeof loadAccount>>;
  owner: string;
}> {
  // 单实例：同账号只允许一个 daemon 占用同一个 bot token。
  // `wimind start` 有 wrapper.pid 守卫；这里挡住直接 `wimind daemon` / `npm run daemon`，以及两套 runner 并存。
  const pidFile = path.join(DATA_DIR, "daemon.pid");
  const recordedPid = readPidFile(pidFile);
  const existing = findOtherOurProcess(recordedPid, process.pid, CLI_PID_MARKERS);
  if (existing.pid) {
    log.info(`another daemon is already running for this account (pid=${existing.pid}); exit.`);
    process.exit(DAEMON_ALREADY_RUNNING_EXIT_CODE);
  }
  if (existing.unknown) {
    // 查询失败不能当成「没有别的实例」：两个 daemon 抢同一个 bot token 会互相吞消息。
    log.error(
      `无法确认 pid=${recordedPid} 是否另一个 wemind daemon（${existing.error ?? "进程命令行查询失败"}）；为避免双开抢同一 bot token，本次不启动。确认该 pid 不是 wemind 后删除 ${pidFile} 再试。`,
    );
    process.exit(DAEMON_ALREADY_RUNNING_EXIT_CODE);
  }
  // ESM adapter 的预加载必须在单实例守卫之后：重复 daemon 不应先执行第三方插件顶层代码。
  log.info("preloading agent adapters…");
  const preloaded = await preloadAgentAdapters();
  for (const problem of preloaded.problems) log.warn(problem);
  // 启动即校验大脑：早失败、说人话——避免「进程看着正常、直到第一条消息才炸」（历史上表现为反复「⏳ 响应中断了，正在自动重试…」，实为默认大脑的二进制没装）。
  // 先种槽位再校验：此后运行期一律从槽位取 agent（热切换会更新它，见 agent-slot.ts），启动期与运行期同一个来源。
  const registry = getAgentRegistry();
  if (registry.dirError) log.warn(registry.dirError);
  for (const broken of Object.values(registry.broken))
    log.warn(`本机 agent 定义不可用（不会被选上）：${brokenAgentDefinitionMessage(broken)}`);
  seedSlots(loadBrainConfig());
  const agent = getAgent("brain");
  const brainProblem = agentProblem(agent);
  if (brainProblem) {
    log.error(`FATAL 大脑不可用：${brainProblem}`);
    process.exit(BRAIN_CONFIG_EXIT_CODE); // 后台守护进程据此停止自动重启（配置错误重拉无益）
  }
  log.info(
    `brain=${agent.name} bin=${agent.bin} args=[${agent.args.join(" ")}] shell=${agent.shell} (source: ${agent.source})`,
  );
  const brainSource = findAgentDefinitionSource(agent.name);
  if (brainSource?.kind === "local")
    log.warn(`agent 定义来自本机（整条覆盖同名内置）：${agent.name} ← ${brainSource.file}`);
  // 运行时身份：list 在 daemon 活着时据此显示「实际生效的大脑」（brain.pid 要等 ACP 懒启动才有）
  writeBrainState(DATA_DIR, agent);
  const wagent = getAgent("worker");
  if (wagent.name !== agent.name)
    log.info(
      `worker=${wagent.name} bin=${wagent.bin} args=[${wagent.args.join(" ")}] (source: ${wagent.source})`,
    );
  // 任务大脑不可用只警告、不退出：只聊天的用户不受影响，但派发任务会失败——早说清楚比任务静默失败好。
  const workerProblem = agentProblem(wagent);
  if (workerProblem) log.warn(`任务大脑不可用（派发任务会失败）：${workerProblem}`);
  const account = loadAccount();
  if (!account?.botToken) {
    log.info("not logged in; run the MCP login_qrcode flow first.");
    process.exit(1);
  }
  const owner = process.env.WECHAT_OWNER_ID?.trim() || account.userId; // 登录者：始终授权（兜底校验）
  if (owner) await addAllowFromAsync(owner, DATA_DIR); // 种入登录者白名单(自动迁移老账号)；新登录在 finalize 已配对
  // 写 PID 文件，供管理命令（logout/delete）精确定位并停止本账号的 daemon
  try {
    fs.writeFileSync(pidFile, String(process.pid), "utf-8");
  } catch {
    /* best-effort */
  }
  // 退出时连带收掉池里的全部 worker：Windows 上子进程不会随父进程退出，漏掉就是一堆孤儿 agent 进程。
  // （任务表不在这里改状态：下次启动统一标「已中断」——那才是它真实的处境。）
  registerDaemonCleanup(pidFile);
  // 防御：任何未捕获的 promise 拒绝/异常（多为瞬时网络 fetch failed 或回合内 send 被拒）只记录、不退出，避免 daemon 崩溃丢掉在途回合、用户卡在心跳。此前的 code=1 崩溃即源于此类未捕获拒绝。
  process.on("unhandledRejection", (reason) => {
    log.error("unhandledRejection:", describeError(reason, import.meta.url));
  });
  process.on("uncaughtException", (err) => {
    log.error("uncaughtException:", describeError(err, import.meta.url));
  });
  return { account, owner: owner ?? account.userId };
}
