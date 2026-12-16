import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { accountDir } from "@wemind/wechat-ilink-core";
import { resolveCliEntryPath } from "../shared/cli-entry.js";
import { stableExecPath } from "../shared/launcher-env.js";

/**
 * 让「系统」去执行这次重启（`wemind restart --detach`）。
 *
 * 为什么需要它：`wemind restart` 要换掉整条链（wrapper / daemon / brain / worker），
 * 而 brain 自己就在这条链上——用 `taskkill /T` 杀树会连发起者和它刚 spawn 的启动器一起杀掉，
 * 剩下的就没人再拉起来了（2026-12-08 那次 21 分钟断线就是这么来的）。
 * 所以触发者必须站在 wrapper 之上：Windows 用计划任务（父进程是 svchost.exe 的任务计划服务），
 * Linux 用 systemd-run 的瞬时单元。任务自己按延迟跑 `wemind restart <key>`，与手动敲完全一样。
 *
 * 延迟是必须的：调用方（通常是 brain 自己）还要把「马上重启」的回执发出去，
 * 立刻杀会让用户只看到连接断掉、看不到原因。
 */

export type RunCommand = (cmd: string, args: string[]) => { ok: boolean; out: string };

export type ScheduleDeps = {
  /** 单测用：默认 process.platform。 */
  platform?: NodeJS.Platform;
  /** 单测用：默认 execFileSync 包装。 */
  run?: RunCommand;
  /** 单测用：默认 process.execPath 的稳定联接路径。 */
  nodePath?: string;
  /** 单测用：默认 process.argv[1]（用户装的那个 bin）。 */
  cliPath?: string;
  /** 单测用：账号目录。 */
  dir?: (key: string) => string;
};

export type ScheduleResult = { ok: boolean; msg: string };

const DEFAULT_DELAY_SEC = 30;

/** 计划任务名：只含账号 key（十六进制），无空格与引号，可直接拼进命令行。 */
export function taskName(key: string): string {
  return `wemind-restart-${key}`;
}

function defaultRun(cmd: string, args: string[]): { ok: boolean; out: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out ?? "" };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const out = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim() || (err.message ?? String(e));
    return { ok: false, out };
  }
}

/**
 * Windows 的计划任务动作写成一个 .cmd，避免 `schtasks /tr` 里再套两层引号（路径带空格时最容易被拆坏）。
 * 环境变量显式写死：计划任务不继承当前 shell 的 WEMIND_HOME / WEMIND_RUNNER，漏了会重启到别的数据目录。
 */
export function writeTaskScript(
  file: string,
  opts: {
    nodePath: string;
    cliPath: string;
    key: string;
    delaySec: number;
    env: NodeJS.ProcessEnv;
  },
): void {
  const lines = ["@echo off", "chcp 65001 >nul", `timeout /t ${opts.delaySec} /nobreak >nul`];
  for (const name of ["WEMIND_HOME", "WEMIND_RUNNER", "NODE_OPTIONS"]) {
    const v = opts.env[name];
    if (v) lines.push(`set "${name}=${v}"`);
  }
  lines.push(`"${opts.nodePath}" "${opts.cliPath}" restart ${opts.key}`, "");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\r\n"), "utf-8");
}

/**
 * 安排一次「系统执行」的重启。成功只代表**已交给系统**，不代表已经重启完。
 */
export function scheduleRestart(
  keys: string[],
  options: { delaySec?: number; deps?: ScheduleDeps } = {},
): ScheduleResult {
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const run = deps.run ?? defaultRun;
  const delaySec = Math.max(0, Math.round(options.delaySec ?? DEFAULT_DELAY_SEC));
  const nodePath = deps.nodePath ?? stableExecPath(process.execPath);
  const cliPath = deps.cliPath ?? resolveCliEntryPath(process.argv[1] ?? "");
  const dirOf = deps.dir ?? ((key: string) => accountDir(key));
  if (!cliPath)
    return {
      ok: false,
      msg: "找不到当前 cli.js 的路径（process.argv[1] 为空），请手动执行 `wemind restart`。",
    };

  const ok: string[] = [];
  const failed: string[] = [];
  for (const key of keys) {
    const name = taskName(key);
    if (platform === "win32") {
      const file = path.join(dirOf(key), "restart-task.cmd");
      // 脚本写盘失败（目录被占、权限不对）时直接报错，不要留一个空任务让人以为已经安排好了。
      try {
        writeTaskScript(file, { nodePath, cliPath, key, delaySec, env: process.env });
      } catch (e) {
        failed.push(`${key}：写不了 ${file}（${(e as Error).message}）`);
        continue;
      }
      // /st 只是「一次性任务」的必填占位时间，真正的触发用 /run；/f 覆盖同名旧任务。
      const created = run("schtasks", [
        "/create",
        "/tn",
        name,
        "/tr",
        file,
        "/sc",
        "once",
        "/st",
        "23:59",
        "/f",
      ]);
      if (!created.ok) {
        failed.push(`${key}：登记计划任务失败（${created.out || "schtasks 无输出"}）`);
        continue;
      }
      const started = run("schtasks", ["/run", "/tn", name]);
      if (!started.ok) {
        failed.push(`${key}：任务已登记但触发失败（${started.out || "schtasks 无输出"}）`);
        continue;
      }
      // 起跑后就删：一次性任务的 /st 只是占位，留着会在那个时刻（默认 23:59）再触发一次重启。
      // 删任务不会打断已经开始的那次运行（实测：删后 6 秒仍写完了标记文件），所以顺序是 run → delete。
      //
      // 删除失败**不算失败**：有些系统上 /delete 会对「正在运行的任务」回错，而那一刻重启已经排上了，
      // 把它算成失败会让用户以为没安排成、又手动重启一次。残留代价只是任务表里多一条一次性任务（23:59 再跑一次重启）。
      const deleted = run("schtasks", ["/delete", "/tn", name, "/f"]);
      if (!deleted.ok)
        console.warn(
          `计划任务 ${name} 已触发，但删除失败（${deleted.out || "schtasks 无输出"}）：重启仍会按时发生；若任务表里残留这条一次性任务，可手动 \`schtasks /delete /tn ${name} /f\`。`,
        );
      ok.push(key);
    } else if (platform === "linux") {
      // 瞬时单元由 systemd 自己拉起，父进程不在 daemon 的进程树里，与计划任务同理。
      const r = run("systemd-run", [
        "--user",
        `--on-active=${delaySec}s`,
        `--unit=${name}`,
        "--collect",
        nodePath,
        cliPath,
        "restart",
        key,
      ]);
      if (r.ok) ok.push(key);
      else failed.push(`${key}：systemd-run 失败（${r.out || "无输出"}）`);
    } else {
      failed.push(`${key}：${platform} 暂不支持自动脱离，请手动执行 \`wemind restart ${key}\``);
    }
  }

  const parts: string[] = [];
  if (ok.length) {
    parts.push(
      `已交给系统执行（约 ${delaySec} 秒后先停整条链、再启动）：${ok.join(", ")}。这期间本会话会断开，重启完继续用。`,
    );
  }
  if (failed.length) parts.push(`未安排：${failed.join("；")}`);
  return { ok: failed.length === 0, msg: parts.join("\n") };
}
