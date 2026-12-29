#!/usr/bin/env node
import path from "node:path";
import {
  print,
  listAccounts,
  WEMIND_ROOT,
  accountDir,
  setLabel,
  setDefaultKey,
  addAllowFrom,
  removeAllowFrom,
  readAllowFrom,
} from "@wemind/wechat-ilink-core";
import { cmdBrain } from "./subcommands/cli-brain.js";
import { cmdAgent, AGENT_USAGE } from "./subcommands/cli-agent.js";
import { cmdAgentVerify } from "./subcommands/cli-agent-verify.js";
import { cmdLogin, finalizeStaging } from "./subcommands/cli-login.js";
import { cmdSession, cmdSessionCurrent } from "./subcommands/cli-session.js";
import { cmdAutostart } from "./subcommands/autostart.js";
import { cmdLog, LOG_USAGE, parseLogArgs } from "./subcommands/cli-log.js";
import { cmdChat } from "./subcommands/cli-chat.js";
import { cmdMemory } from "./subcommands/cli-memory.js";
import { cmdConfig, cmdEnv, cmdMcp, cmdWorkspace } from "./subcommands/cli-config.js";
import { cmdControlMcp } from "./subcommands/cli-control-mcp.js";
import { cmdTui } from "./subcommands/cli-tui.js";
import { cmdUpgrade } from "./subcommands/upgrade.js";
import { cmdRebuild } from "./subcommands/rebuild.js";
import { formatApplyStatus } from "./apply-plan.js";
import { isApplyRunning } from "./apply-orchestrator.js";
import { pickKey, resolveKey } from "./cli-context.js";
import {
  cmdTask,
  cmdTaskComputerContinue,
  cmdTaskHandoff,
  cmdTaskList,
  cmdTaskReply,
  cmdTaskResumeAll,
  cmdTaskRestore,
  cmdTaskStatus,
  cmdTaskEnd,
  cmdTaskStop,
  parseTaskReplyArgs,
  resolveTaskCwd,
} from "./subcommands/cli-task.js";
import {
  cmdTaskDispatchJson,
  cmdTaskListJson,
  cmdTaskReplyJson,
  cmdTaskReplyHuman,
  cmdTaskShow,
  cmdTaskShowJson,
  cmdTaskStopJson,
  cmdTaskWhoami,
  parseTaskJsonArgs,
  taskJsonParseError,
  taskUsageError,
} from "./subcommands/cli-task-api.js";
import {
  cmdAdopt,
  cmdDelete,
  cmdList,
  cmdLogout,
  cmdRestart,
  cmdRestartAll,
  cmdRestartKeys,
  cmdStart,
  cmdStartAll,
  cmdStartKeys,
  cmdStop,
  cmdStopAll,
  cmdStopKeys,
} from "./account-commands.js";
import { scheduleRestart } from "./scheduled-restart.js";
import { restartDaemon, startDaemon } from "./process-lifecycle.js";
import { ensureControlHub, restartControlHub, stopControlHub } from "../control-mcp/hub/manager.js";
import { CLI_VERSION, versionLine } from "../shared/version.js";
import { renderHelp, foldWidth, parseTaskIdList } from "../ipc/chat-commands.js";
import { preloadAgentAdapters } from "../agents/agent-adapter-loader.js";

export { pickKey } from "./cli-context.js";
export { agentLabel } from "./subcommands/cli-brain.js";
export { createLoginStagingDir } from "./subcommands/cli-login.js";
export { parseTaskReplyArgs, resolveTaskCwd, taskAckOutcome } from "./subcommands/cli-task.js";
// 测试与旧调用方按 `manage.ts` 取这些进程辅助函数；实现已移到 process-lifecycle.ts。
export { brainRecord, descendantPids, stopSummary, deleteGuard } from "./process-lifecycle.js";

/**
 * WeMind 多账号管理 CLI。
 * 账号 key = 由微信 botId 派生的唯一标识；每个账号独立目录 ~/.wemind/<key>。
 * label = 人类可读别名（可改、可重复）；管理命令可用 key 或 label 选择账号。
 * 推荐用 `login` 一条命令完成：自刷新二维码 → 扫码 → 自动登记（→ 可选自动启动）。
 *
 * 拆分子模块（2026-11-06）：账号命令在 account-commands.ts，进程启停在 process-lifecycle.ts，
 * 大脑/登录/会话/任务的命令实现在 subcommands/；本文件只做参数解析与分派。
 */

/** 旧流程的固定暂存目录：仅 `wimind finalize` 兼容命令使用；新登录走 createLoginStagingDir()。 */
const LEGACY_STAGING = path.join(WEMIND_ROOT, ".staging");

export async function runManage(argv: string[]): Promise<void> {
  // cli.ts 已预加载；这里再调一次是幂等的，方便测试/其它入口直接调用 runManage。
  await preloadAgentAdapters();
  const hubMsg = (): string => {
    const r = ensureControlHub();
    return r.disabled ? "" : r.msg;
  };
  const withHub = (out: string, msg: string): string => (msg ? `${out}\n${msg}` : out);
  const cmd = argv.shift();
  const rest = [...argv];
  // autostart 的 --key / --label 是**子命令参数**：跳过下面的全局开关解析，否则会被 takeValue("--label") 抽走。
  const isAutostart = cmd === "autostart";
  // control-mcp 的 --agent 是子命令参数（install/remove/status），不能被全局 --agent 抽走。
  const keepsSubAgent = isAutostart || cmd === "control-mcp";
  // 取开关值：缺值（`--cwd` 后面没东西，或紧跟另一个开关）直接报错——以前会静默当成「没写」，用默认值继续跑。
  const takeValue = (flag: string): string | undefined => {
    if (isAutostart) return undefined;
    const i = rest.indexOf(flag);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${flag} 缺少参数值`);
    rest.splice(i, 2);
    return v;
  };
  // 只给真正用全局开关的命令抽取，避免吞掉子命令自己的同名参数：
  // `agent probe --cwd`、`brain ... --label` 等都应由子命令自己解析。
  const takesLabel = ["login", "adopt", "finalize"].includes(cmd ?? "");
  const takesStart = cmd === "login";
  const takesRunner = cmd === "login" || cmd === "start" || cmd === "restart";
  const takesTaskFlags = cmd === "task";
  const label = takesLabel ? takeValue("--label") : undefined;
  const si = takesStart ? rest.indexOf("--start") : -1;
  const autoStart = si >= 0;
  if (autoStart) rest.splice(si, 1);
  let loginDefaultChoice: "yes" | "no" | undefined;
  if (cmd === "login") {
    const yesIdx = rest.indexOf("--default");
    const noIdx = rest.indexOf("--no-default");
    if (yesIdx >= 0 && noIdx >= 0) throw new Error("--default 与 --no-default 不能同时使用");
    if (yesIdx >= 0) {
      loginDefaultChoice = "yes";
      rest.splice(yesIdx, 1);
    }
    if (noIdx >= 0) {
      loginDefaultChoice = "no";
      rest.splice(noIdx, 1);
    }
  }
  const cwd = takesTaskFlags ? takeValue("--cwd") : undefined;
  const runner = takesRunner ? takeValue("--runner") : undefined;
  if (runner && !["builtin", "pm2"].includes(runner.toLowerCase()))
    throw new Error(`未知 runner「${runner}」（可用：builtin / pm2）`);
  const agentKey = keepsSubAgent || !takesTaskFlags ? undefined : takeValue("--agent");

  if ((cmd === "start" || cmd === "restart") && isApplyRunning(WEMIND_ROOT)) {
    throw new Error(
      "更新正在执行（apply 锁持有中），此时启动/重启会与新代码替换冲突。等更新结束并查看 wemind update-status。",
    );
  }
  switch (cmd) {
    case "autostart":
      await cmdAutostart(rest);
      break;
    case "version":
    case "--version":
    case "-v":
      print(versionLine());
      break;
    case "login":
      await cmdLogin(label, autoStart, runner, { startDaemon }, loginDefaultChoice);
      break;
    case "list":
      print(cmdList());
      break;
    case "log": {
      if (rest[0] === "help" || rest.includes("--help") || rest.includes("-h")) {
        print(LOG_USAGE);
        break;
      }
      const opts = parseLogArgs(rest);
      print(cmdLog(pickKey(opts.sel), opts));
      break;
    }
    case "brain":
      print(await cmdBrain(rest, { restartDaemon }));
      break;
    case "agent": {
      // verify 单独实现（会派真任务、读日志），但它复用 cli-agent 的 checkTarget。
      const sub = (rest[0] ?? "list").toLowerCase();
      print(sub === "verify" ? await cmdAgentVerify(rest.slice(1)) : await cmdAgent(rest));
      break;
    }
    case "config":
      print(await cmdConfig(rest));
      break;
    case "chat":
      print(cmdChat(rest));
      break;
    case "memory":
      print(cmdMemory(rest));
      break;
    case "mcp":
      print(cmdMcp(rest));
      break;
    case "control-mcp": {
      const out = await cmdControlMcp(rest);
      // proxy 是长期 stdio 服务，结束时 stdout 不能多写换行（会污染 MCP 帧）。
      if (out) print(out);
      break;
    }
    case "tui": {
      const out = await cmdTui(rest);
      // 打开面板时 TUI 直接接管终端；结束时不能再补一行输出。
      if (out) print(out);
      break;
    }
    case "upgrade": {
      const out = await cmdUpgrade(rest);
      if (out) print(out);
      break;
    }
    case "rebuild":
      print(await cmdRebuild(rest));
      break;
    case "update-status":
      print(formatApplyStatus(WEMIND_ROOT));
      break;
    case "workspace":
      print(cmdWorkspace(rest));
      break;
    case "env":
      print(cmdEnv(rest));
      break;
    case "session": {
      const sub = (rest[0] ?? "").toLowerCase();
      if (sub === "current") print(cmdSessionCurrent(pickKey(rest[1])));
      else print(await cmdSession(rest));
      break;
    }
    case "adopt":
      print(cmdAdopt(rest[0], label));
      break;
    case "start": {
      // 省略参数 = 启动**所有**已登记账号（与 restart 一致，避免“只起一个号”的意外分叉）
      const sel = accountSelection(rest);
      const out = sel.all
        ? cmdStartAll(runner)
        : sel.keys.length > 1
          ? cmdStartKeys(sel.keys, runner)
          : cmdStart(sel.keys[0], runner);
      print(withHub(out, hubMsg()));
      break;
    }
    case "stop": {
      // 省略参数 = 停止**所有**已登记账号；只停一个要显式写 key/label
      const sel = accountSelection(rest);
      if (sel.all) print(`${cmdStopAll()}\n${stopControlHub().msg}`);
      else if (sel.keys.length > 1) print(cmdStopKeys(sel.keys));
      else print(cmdStop(sel.keys[0]));
      break;
    }
    case "restart": {
      // 省略参数 = 重启**所有**已登记账号：多号分两次起会各跑一套内存里的旧代码，行为会不一致。
      // 只重启一个号必须显式写出 key/label（自启/局部维护场景用）。
      const flags = parseRestartFlags(rest);
      const sel = accountSelection(flags.rest);
      if (flags.detach) {
        // 交给系统（计划任务 / systemd 瞬时单元）延迟执行：整条链会被换掉，发起者自己也在其中，
        // 所以在树内直接 stop 只会把自己杀掉、没人再拉起来。见 scheduled-restart.ts。
        const keys = sel.all
          ? listAccounts().map((a) => a.key)
          : sel.keys.map((k) => resolveKey(k));
        if (!keys.length) {
          print("（无已登记账号）。用 `login` 添加。");
          break;
        }
        const r = scheduleRestart([...new Set(keys)], {
          delaySec: flags.delaySec,
        });
        print(r.msg);
        if (!r.ok) process.exitCode = 1;
        break;
      }
      if (sel.all) print(`${cmdRestartAll(runner)}\n${restartControlHub()}`);
      else if (sel.keys.length > 1) print(withHub(cmdRestartKeys(sel.keys, runner), hubMsg()));
      else print(withHub(cmdRestart(sel.keys[0], runner), hubMsg()));
      break;
    }
    case "task":
      {
        const parsed = parseTaskJsonArgs(rest);
        const argError = taskJsonParseError(parsed);
        if (argError) {
          print(argError);
          break;
        }
        if (parsed.json)
          print(
            await cmdTaskDispatchJson(parsed.args[1], parsed.args[0] ?? "", {
              ...(cwd ? { cwd } : {}),
              ...(agentKey ? { agent: agentKey } : {}),
              ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
            }),
          );
        else print(await cmdTask(rest[0], cwd, rest[1], agentKey));
      }
      break;
    case "task-reply": {
      // 编号与正文可同参数也可分开：`"#3 内容"` / `"#3" "内容"` / `3 "内容"` / `"内容"`。
      const parsed = parseTaskJsonArgs(rest);
      const argError = taskJsonParseError(parsed);
      if (argError) {
        print(argError);
        break;
      }
      const { text, sel, id } = parseTaskReplyArgs(parsed.args);
      if (parsed.json)
        print(
          await cmdTaskReplyJson(
            sel,
            text,
            id ? String(id) : undefined,
            parsed.from,
            parsed.requestId,
            parsed.expectsReply,
          ),
        );
      else if (parsed.from || parsed.requestId || parsed.expectsReply)
        print(
          await cmdTaskReplyHuman(
            sel,
            text,
            id ? String(id) : undefined,
            parsed.from,
            parsed.requestId,
            parsed.expectsReply,
          ),
        );
      else print(await cmdTaskReply(text, sel, id));
      break;
    }
    case "task-resume-all":
      print(await cmdTaskResumeAll(rest[0]));
      break;
    case "task-restore": {
      const [first, second] = rest;
      const idMatch = first?.match(/^[#＃]?(\d+)$/);
      if (idMatch) print(await cmdTaskRestore(Number(idMatch[1]), undefined, second));
      else print(await cmdTaskRestore(undefined, first || undefined, first ? second : undefined));
      break;
    }
    case "task-handoff": {
      let agent: string | undefined;
      let cwdArg: string | undefined;
      let summary: string | undefined;
      const positional: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--agent" || a === "--cwd" || a === "--summary") {
          const v = rest[i + 1];
          if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${a} 缺少参数值`);
          if (a === "--agent") agent = v;
          else if (a === "--cwd") cwdArg = v;
          else summary = v;
          i++;
        } else positional.push(a);
      }
      const [sessionId, sel] = positional;
      if (!sessionId) {
        print(
          "用法: wemind task-handoff <session-id> [<key|label>] [--agent <名字>] [--cwd <目录>] [--summary <摘要>]",
        );
        break;
      }
      print(
        await cmdTaskHandoff(
          sessionId,
          {
            ...(agent ? { agent } : {}),
            ...(cwdArg ? { cwd: resolveTaskCwd(cwdArg) } : {}),
            ...(summary ? { summary } : {}),
          },
          sel,
        ),
      );
      break;
    }
    case "task-computer-continue": {
      const idMatch = rest[0]?.match(/^[#＃]?(\d+)$/);
      if (!idMatch) {
        print("用法: wemind task-computer-continue <编号> [<key|label>]");
        break;
      }
      print(await cmdTaskComputerContinue(Number(idMatch[1]), rest[1]));
      break;
    }
    case "task-list": {
      const parsed = parseTaskJsonArgs(rest);
      const argError = taskJsonParseError(parsed);
      if (argError) {
        print(argError);
        break;
      }
      if (parsed.json) print(await cmdTaskListJson(parsed.args[0], parsed.limit));
      else print(cmdTaskList(parsed.args[0], parsed.limit));
      break;
    }
    case "task-show": {
      const parsed = parseTaskJsonArgs(rest);
      const argError = taskJsonParseError(parsed);
      if (argError) {
        print(argError);
        break;
      }
      if (!parsed.args[0]) {
        const message = "用法: wemind task-show <编号> [<key|label>] [--json] [--full]";
        if (parsed.json) {
          print(taskUsageError(message));
          break;
        }
        throw new Error(message);
      }
      if (parsed.json) print(await cmdTaskShowJson(parsed.args[1], parsed.args[0], parsed.full));
      else print(await cmdTaskShow(pickKey(parsed.args[1]), parsed.args[0], parsed.full));
      break;
    }
    case "task-whoami": {
      const parsed = parseTaskJsonArgs(rest);
      const argError = taskJsonParseError(parsed);
      if (argError) {
        print(argError);
        break;
      }
      print(cmdTaskWhoami(parsed.args[0], parsed.task, parsed.json));
      break;
    }
    case "task-status":
      print(cmdTaskStatus(rest[0]));
      break;
    case "task-stop": {
      const t = parseTaskTargetArgs(rest);
      if (t.argError) {
        print(t.argError);
        break;
      }
      if (t.json) print(await cmdTaskStopJson(t.sel, t.id, "stop"));
      else print(await cmdTaskStop(t.sel, t.id));
      break;
    }
    case "task-end": {
      const t = parseTaskTargetArgs(rest);
      if (t.argError) {
        print(t.argError);
        break;
      }
      if (t.json) print(await cmdTaskStopJson(t.sel, t.id, "end"));
      else print(await cmdTaskEnd(t.sel, t.id));
      break;
    }
    case "label": {
      const k = resolveKey(rest[0]);
      setLabel(k, rest.slice(1).join(" "));
      print(`已设置 ${k} 的别名为「${rest.slice(1).join(" ")}」`);
      break;
    }
    case "set-default": {
      const k = resolveKey(rest[0]);
      setDefaultKey(k);
      print(`默认账号 = ${k}`);
      break;
    }
    case "logout":
      print(await cmdLogout(rest[0]));
      break;
    case "delete":
      print(cmdDelete(rest[0]));
      break;
    case "finalize": {
      const { msg } = finalizeStaging(LEGACY_STAGING, label);
      print(msg);
      break;
    } // 兼容旧流程（staging 已有登录时直接收进账号目录）
    case "allow": {
      const k = resolveKey(rest[0]);
      const uid = rest[1];
      if (!uid) throw new Error("用法: allow <key|label> <userId>");
      const list = addAllowFrom(uid, accountDir(k));
      print(`已加入白名单 ${uid} → ${k}\n当前清单(${list.length})：${list.join(", ")}`);
      break;
    }
    case "revoke": {
      const k = resolveKey(rest[0]);
      const uid = rest[1];
      if (!uid) throw new Error("用法: revoke <key|label> <userId>");
      const list = removeAllowFrom(uid, accountDir(k));
      print(
        `已从白名单移除 ${uid} → ${k}\n当前清单(${list.length})：${list.join(", ") || "（空）"}`,
      );
      break;
    }
    case "allowlist": {
      const k = resolveKey(rest[0]);
      const list = readAllowFrom(accountDir(k));
      print(
        `${k} 登录者白名单(${list.length})：\n${list.map((u) => "  - " + u).join("\n") || "  （空）"}`,
      );
      break;
    }
    case "help":
    case "--help":
    case "-h":
    case undefined:
      print(helpText());
      break;
    default:
      // 拼错命令不能静默成功：脚本里 `wemind strat x` 以前 exit 0，看起来像成功。
      // 提示与帮助都走 stderr（stdout 保持为空），并以 2 退出（2 = 用法错误，与「运行出错」的 1 区分）。
      console.error(`未知命令：${cmd}`);
      console.error(helpText());
      process.exitCode = 2;
  }
}

/**
 * 摘出 `restart` 的 `--detach` / `--delay <秒>`，剩下的才是账号参数。
 * 单独成函数是为了让 `accountSelection` 不必认识连接方式上的开关。
 */
export function parseRestartFlags(rest: string[]): {
  detach: boolean;
  delaySec?: number;
  rest: string[];
} {
  let detach = false;
  let delaySec: number | undefined;
  const keep: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--detach") {
      detach = true;
      continue;
    }
    if (arg === "--delay") {
      const n = Number.parseInt(rest[i + 1] ?? "", 10);
      if (Number.isFinite(n) && n >= 0) {
        delaySec = n;
        i++;
        continue;
      }
      throw new Error("--delay 后面要跟一个秒数");
    }
    if (arg.startsWith("--delay=")) {
      const n = Number.parseInt(arg.slice("--delay=".length), 10);
      if (!Number.isFinite(n) || n < 0) throw new Error("--delay 后面要跟一个秒数");
      delaySec = n;
      continue;
    }
    keep.push(arg);
  }
  return { detach, delaySec, rest: keep };
}

/**
 * start / stop / restart 共用的目标选择：省略参数或写 `--all` / `all` / `全部` → 全部已登记账号；
 * 否则按键位逐个处理（多个也行）。
 *
 * 为什么默认全部：每个账号是**独立进程**，旧代码只在各自启动时载入内存；只起/停/重启一个号，
 * 剩下的号会跟它不同步（新旧两套行为）。想只动一个必须显式写出 key/label。
 */
export function accountSelection(rest: string[]): {
  all: boolean;
  keys: string[];
} {
  if (!rest.length) return { all: true, keys: [] };
  if (["--all", "all", "全部"].includes((rest[0] ?? "").toLowerCase()))
    return { all: true, keys: [] };
  return { all: false, keys: rest };
}

/**
 * `task-stop` / `task-end` 共用的位置参数解析：编号列表、all、或只给账号 key。
 * 看着像编号却认不出时报错，不能默默当成「唯一那条」。
 */
function parseTaskTargetArgs(rest: string[]): {
  argError?: string;
  json: boolean;
  id?: number | "all" | number[];
  sel?: string;
} {
  const parsed = parseTaskJsonArgs(rest);
  const argError = taskJsonParseError(parsed);
  if (argError) return { argError, json: parsed.json };
  const a = parsed.args[0];
  let id: number | "all" | number[] | undefined;
  let sel = parsed.args[1];
  if (a === "all" || a === "全部") id = "all";
  else if (a && /^[#\d\s,、-]+$/.test(foldWidth(a))) {
    // `3` / `1,3` / `1 3` / `2-5`：与微信同一条解析（parseTaskIdList）。
    const ids = parseTaskIdList(a);
    if (!ids) {
      const message = `认不出任务编号 ${a}（写成 1,3 或 2-5；编号必须是正整数）`;
      if (parsed.json) return { argError: taskUsageError(message), json: true };
      throw new Error(message);
    }
    id = ids.length === 1 ? ids[0] : ids;
  } else if (a) {
    // 只给了账号 key/label（`wemind task-stop wp`）：对该账号下唯一那条执行。
    sel = a;
  }
  return { json: parsed.json, id, sel };
}

export function helpText(): string {
  return `WeMind 多账号管理（wemind v${CLI_VERSION}）
用法: wemind <command>            其余：wemind version | help

  login [--label 名] [--start] [--default|--no-default]   一条命令完成扫码登录：自刷新二维码 + 自动登记（首个账号自动默认；第二个起会询问是否设为默认；--start 顺带启动 daemon）
  list                           列出账号、别名、运行状态（含 brain 进程与 worker 池）
  log [key|label] [--lines N] [--errors] [--file N]
                                 看该账号 daemon.log 尾部（默认 50 行、全量日志；--errors 只筛错误行；--file 1 看轮转文件）
  start                          启动所有已登记账号并确保控制 MCP hub 运行（已在运行的只提示，不重复启动）
  start <key|label> [<key>…]     只启动写出的账号（--all 同义于省略）
  stop                           停止所有已登记账号（连带各自 brain、worker 进程树与控制 MCP hub）
  stop <key|label> [<key>…]      只停止写出的账号（--all 同义于省略；hub 保持运行）
  restart                        重启所有已登记账号，并重启控制 MCP hub（先停整条链，停干净再起）
  restart <key|label> [<key>…]   只重启写出的账号（hub 保持运行）
  restart --detach [--delay 秒]  交给系统延迟重启整条链（默认 30 秒；Agent 重启自己只能用它）
  autostart install [--all|--key <key>|--label 名]
                                 安装开机自启（默认所有账号；检测到 PM2 优先用 PM2，否则用系统触发器）
  autostart status               查看自启方式与冲突（none / native-only / pm2-only / mixed）
  autostart uninstall            移除自启（PM2 实例与计划任务/systemd/LaunchAgent 一并清理）
  brain set <agent 名|auto> [--bin X] [--args "…"] [--extra-args "…"] [--shell|--no-shell] [--model X|auto] [--restart] [<key|label>]
                                 改账号大脑**配置**（写 brain.json；只给 agent 名且 daemon 认桥时当场应用；带 --bin/--args/--extra-args/--shell/--model 只写盘——除 --shell 外可用同名 brain switch 当场应用；--extra-args 追加在预设参数后，不会漏掉 ACP 子命令）
  brain unset|check|show [<key|label>]   清除配置 / 真机 ACP 自检 / 查看配置与生效情况
  agent list|show|guide|spec|probe|check|verify [...]
                                 查看/校验/探测 agent 定义（本机定义放 ${WEMIND_ROOT}/.agents/<name>.json；probe --draft 产草稿）
                                 guide 是本机接入步骤；verify 一条命令验到底（默认不切换大脑）
  config show|home-mode|reload [--key <key|label>]
                                 查看/设置 homeMode（direct/managed）与运行时路径
  config reply-style [concise|off] [--key <key|label>]
                                 微信侧回复风格（写 <账号>/wechat-settings.json；只影响措辞，不改 Agent 配置）
  config delegation [auto|off] [--key <key|label>]
                                 brain 主动派活开关（默认 auto；off 只关自动派发，外部 MCP 不受影响）
  config agent show|get|set|unset|edit <agent> [<file#键路径>] [值] [--file <相对路径>]
                                 默认改**真实 Agent 配置**（JSON/JSONC；写前备份）
  config wechat show|edit <agent>
                                 只改微信独享 overlay（mcp.disable / mcp.extra，不改真实配置）
  chat list|show|turn|search|stats [--limit N] [--agent 名字] [--days N] [--fuzzy] [--key <key|label>]
                                 翻聊天记录、搜关键词、看库多大（只读，库不存在也不会新建）
  chat export [--format md|jsonl|csv] [--out 路径|目录] [--session 会话] [--days N] [--incremental] [--key <key|label>]
                                 导出一份文件（不给 --out 就落到 <数据目录>/exports）
  chat clear --days N --yes [--key <key|label>]
                                 删除 N 天之前的记录（N=0 全删；daemon 也会按保留策略自动清）
  chat config [days 3|7|14|30|0] [max-mb N|0] [on|off] [--key <key|label>]
                                 记多久 / 库体积上限 / 是否记录（0 = 永久或不限；不给参数显示当前档位）
  memory [status|list|search|show|history|export|save|forget|rollback|purge] [...args] [--key <key|label>]
                                 按账号查看/检索/导出/管理记忆（版本可回滚；导出默认落到 <账号目录>/memory/export）
  mcp list|enable|disable|add|remove [--key <key|label>]
                                 管理 brain MCP 激活集 / overlay disable / extra
  control-mcp print-config [--http|--stdio] [--key <key|label>]
                                 打印控制 MCP 客户端配置：省略 --key 输出多账号 hub 固定入口；带 --key 输出该账号钉死配置
  control-mcp proxy [--key <key|label>]
                                 stdio 代理：省略 --key 时为多账号 stdio hub（每次调用按 account 连接对应账号 daemon）；带 --key 钉死该账号
  control-mcp hub start|stop|status|restart [--json]
                                 管理全局控制 MCP hub（默认固定入口 http://127.0.0.1:8777/mcp）
  control-mcp install --agent <name> [--key <key|label>] [--dry-run] [--json]
                                 把 wemind_control 写进 config 型 Agent 的真实配置（先备份）：省略 --key 写 hub HTTP 配置，带 --key 写钉死该账号的 stdio 配置
  control-mcp remove --agent <name> [--json]
                                 从 config 型 Agent 的真实配置移除 wemind_control
  control-mcp status --agent <name> [--json]
                                 查看 wemind_control 是否已写入该 Agent 的配置（含已过期提示）
  control-mcp instructions     打印给 Agent 看的使用/配置说明
  tui [--install]               打开 TUI 运维面板（未安装时提示；--install 先装再开）
  tui install [--from-file 包.tgz]
                                全局安装最新 TUI（与 npm install -g @wemind/tui 等价）
  tui status                    查看全局 TUI 版本、路径与兼容性
  tui uninstall                 全局卸载 TUI
  rebuild [--force] [--delay <秒>] [--runner builtin|pm2] [--no-restart] [--dry-run]
                                源码仓库内安全重建：隔离构建后延迟替换并重启（不边跑边写 dist）
  upgrade [--tag latest|beta] [--force|--yes] [--delay <秒>] [--no-restart] [--dry-run] [--runner builtin|pm2]
                                升级全局 CLI 与已安装的 TUI（延迟到独立进程执行）
  update-status                 查看最近一次 rebuild/upgrade 的状态与日志路径
  workspace show|set <绝对路径>|reset [--role brain|worker]
                                 查看/设置默认工作区；已有会话不变，新会话生效
  env capture|show|clear [--dry-run]   非敏感环境快照（PATH/代理/locale；不含密钥）
  logout <key|label>             停 daemon + 通知下线 + 清凭证（保留目录，可重登）
  delete <key|label>             停 daemon + 删除目录 + 移除注册
  label <key|label> <新别名>     改别名
  set-default <key|label>        设默认账号（省略 --key 的账号类命令与 hub 默认路由都走它）
  adopt <key> [--label 名]       把已存在的账号目录登记进注册表
  allowlist <key|label>          查看该账号的登录者白名单(allowFrom)
  allow <key|label> <userId>     （手动放行）把某 userId 加进白名单（正常只会有登录者本人）
  revoke <key|label> <userId>    （手动移除）从白名单里移除某 userId

【与微信等价的操作指令】以下都能带 [<key|label>]（省略则用默认账号）。
运行中的命令经**控制桥**交给 daemon 执行（CLI 与微信走同一段代码，行为一致）；daemon 没跑时，
读命令照常可用，部分写命令会只改文件或提示先启动。

${renderHelp("owner", "cli", { sections: ["brain", "session", "task", "misc"] })}
  task-show <编号> [<key|label>] [--json] [--full]
                                 查看单条任务：状态、agent、摘要、轮次、工作目录、排队消息、最近结果
  task-whoami [<key|label>] [--task <编号>] [--json]
                                 查看当前进程所属的任务编号（WEMIND_TASK_ID 或父进程 worker 记录），找不到返回 null
  task-handoff <会话 ID> [<key|label>] [--agent <名字>] [--cwd <目录>] [--summary <摘要>]
                                 把电脑上的本地 Agent 会话交给 WeMind，接回为「等你回复」任务（不自动运行）
  task-computer-continue <编号> [<key|label>]
                                 把一条任务转回电脑继续（状态变为「待电脑继续」并给出本地恢复命令）

说明：key = 由微信 botId 派生的唯一标识（目录名）；label = 人类可读别名。多数命令可用 key 或 label。
省略账号的命令（start/stop/restart 不带参数 = **全部账号**）：每个号是独立进程，只动一个会让其余账号停在另一套代码上；只动一个要显式写 key/label。会话/任务类命令仍用**默认账号**：首个登记的账号自动成为默认，可用 set-default 改、list 里看 [默认]。
logout/delete 等破坏性命令仍必须显式指定账号。`;
}
// 入口由 cli.ts 调用 runManage(argv)；此处不再顶层自启。

/** 从完整帮助里抽出某个命令的那一段（命令名精确匹配，避免 `task` 命中 `task-list`）。 */
export function extractHelpSection(help: string, cmd: string): string | undefined {
  const lines = help.split("\n");
  const head = new RegExp(`^ {2}${cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`);
  const start = lines.findIndex((line) => head.test(line));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    if (/^ {2}\S/.test(line)) break;
    end++;
  }
  while (end > start && lines[end - 1]!.trim() === "") end--;
  return lines.slice(start, end).join("\n");
}

/** `wemind <cmd> --help`：给该命令的用法；没单独写就回完整帮助（不会报未知参数）。 */
export function commandHelp(cmd: string): string {
  if (cmd === "agent") return AGENT_USAGE;
  if (cmd === "log") return LOG_USAGE;
  return extractHelpSection(helpText(), cmd) ?? helpText();
}
