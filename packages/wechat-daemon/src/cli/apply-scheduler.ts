import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { applyDir, type ApplyPlan } from "./apply-plan.js";

export type ScheduleApplyResult = { ok: boolean; taskName?: string; msg: string; warning?: string };

export type ScheduleDeps = {
  platform?: NodeJS.Platform;
  run?: (bin: string, args: string[]) => { ok: boolean; out: string };
  root?: string;
  spawnDetached?: (nodePath: string, scriptPath: string, root: string) => boolean;
};

const RUNNER_SCRIPT = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import { spawn } from "node:child_process";',
  'import { fileURLToPath } from "node:url";',
  "",
  "const dir = path.dirname(fileURLToPath(import.meta.url));",
  'const configFile = path.join(dir, "run.json");',
  "let cfg;",
  'try { cfg = JSON.parse(fs.readFileSync(configFile, "utf8")); } catch (error) {',
  '  process.stderr.write("WeMind apply runner: 无法读取 run.json: " + String(error) + "\\n");',
  "  process.exit(1);",
  "}",
  "try { fs.rmSync(configFile, { force: true }); } catch {}",
  'const statusFile = path.join(dir, "status.json");',
  'const planFile = path.join(dir, "plan.json");',
  "const root = cfg.root;",
  'const lockFile = path.join(root, "apply.lock");',
  "function writeFailure(message) {",
  "  let status = null;",
  "  let plan = null;",
  '  try { status = JSON.parse(fs.readFileSync(statusFile, "utf8")); } catch {}',
  '  if (status && (status.finishedAt || status.state === "success" || status.state === "failed")) return;',
  '  try { plan = JSON.parse(fs.readFileSync(planFile, "utf8")); } catch {}',
  "  const now = Date.now();",
  "  const out = {",
  "    id: cfg.id,",
  '    kind: plan?.kind ?? cfg.kind ?? "rebuild",',
  '    state: "failed",',
  "    createdAt: status?.createdAt ?? now,",
  "    updatedAt: now,",
  "    finishedAt: now,",
  '    message: "更新编排器启动失败：" + message,',
  "    errors: [message],",
  "  };",
  '  try { fs.writeFileSync(statusFile, JSON.stringify(out, null, 2) + "\\n", "utf8"); } catch {}',
  "  try {",
  '    const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));',
  "    if (lock && lock.id === cfg.id) fs.rmSync(lockFile, { force: true });",
  "  } catch {}",
  "}",
  'const args = [...(cfg.execArgv ?? []), cfg.cliPath, "_apply", cfg.id];',
  "let child;",
  "try {",
  '  child = spawn(cfg.nodePath, args, { cwd: cfg.root, env: cfg.env, stdio: "ignore", windowsHide: true });',
  "} catch (error) {",
  '  writeFailure("无法启动 " + cfg.nodePath + "：" + String(error?.message ?? error));',
  "  process.exit(1);",
  "}",
  'child.on("error", (error) => {',
  '  writeFailure("无法启动 " + cfg.nodePath + "：" + String(error?.message ?? error));',
  "  process.exit(1);",
  "});",
  'for (const sig of ["SIGINT", "SIGTERM"]) {',
  "  process.once(sig, () => { try { child?.kill(sig); } catch {} });",
  "}",
  'child.on("exit", (code, signal) => {',
  "  if (code === 0) process.exit(0);",
  "  if (code === null || code !== 1) {",
  '    writeFailure("编排器异常退出（code=" + String(code) + (signal ? ", signal=" + signal : "") + "）");',
  "  }",
  "  process.exit(code ?? 1);",
  "});",
  "",
].join("\n");

function defaultRun(bin: string, args: string[]): { ok: boolean; out: string } {
  try {
    const stdout = execFileSync(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8",
    });
    return { ok: true, out: stdout };
  } catch (error) {
    const e = error as { stdout?: unknown; stderr?: unknown; message?: string };
    const out =
      `${String(e.stdout ?? "")}${String(e.stderr ?? "")}`.trim() || e.message || String(error);
    return { ok: false, out };
  }
}

function cmdQuote(value: string): string {
  return `"${value.replace(/%/g, "%%")}"`;
}

function runnerEnv(root: string): NodeJS.ProcessEnv {
  return { ...process.env, WEMIND_HOME: root };
}

function writeRunnerFiles(
  dir: string,
  plan: ApplyPlan,
  opts: { nodePath: string; cliPath: string; root: string; execArgv?: string[] },
): { script: string; config: string } {
  const script = path.join(dir, "run.mjs");
  const config = path.join(dir, "run.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(script, RUNNER_SCRIPT, { encoding: "utf8", mode: 0o644 });
  const data = {
    id: plan.id,
    kind: plan.kind,
    root: opts.root,
    nodePath: opts.nodePath,
    cliPath: opts.cliPath,
    execArgv: opts.execArgv ?? process.execArgv,
    env: runnerEnv(opts.root),
  };
  fs.writeFileSync(config, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
  return { script, config };
}

/**
 * 把一次 apply 交给独立于 daemon 进程树的系统调度器执行。
 * 立即触发任务，真正的延迟由编排器自己 setTimeout（不依赖 timeout/系统休眠）。
 */
export function scheduleApply(
  plan: ApplyPlan,
  opts: { nodePath: string; cliPath: string; root?: string; execArgv?: string[] } = {
    nodePath: process.execPath,
    cliPath: process.argv[1] ?? "",
  },
  deps: ScheduleDeps = {},
): ScheduleApplyResult {
  const platform = deps.platform ?? process.platform;
  const root = deps.root ?? WEMIND_ROOT;
  const run = deps.run ?? defaultRun;
  const dir = applyDir(plan.id, root);

  let files: { script: string; config: string };
  try {
    files = writeRunnerFiles(dir, plan, { ...opts, root });
  } catch (error) {
    return { ok: false, msg: `写更新编排器文件失败：${(error as Error).message}` };
  }

  if (platform === "win32") {
    const name = `wemind-apply-${plan.id}`;
    const file = path.join(dir, "run.cmd");
    try {
      const script = [
        "@echo off",
        `cd /d ${cmdQuote(root)}`,
        `${cmdQuote(opts.nodePath)} ${cmdQuote(files.script)}`,
        "",
      ].join("\r\n");
      fs.writeFileSync(file, script, "utf8");
    } catch (error) {
      return { ok: false, msg: `写计划任务脚本失败：${(error as Error).message}` };
    }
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
    if (!created.ok)
      return { ok: false, msg: `登记计划任务失败：${created.out || "schtasks 无输出"}` };
    const started = run("schtasks", ["/run", "/tn", name]);
    if (!started.ok) {
      run("schtasks", ["/delete", "/tn", name, "/f"]);
      return { ok: false, msg: `触发计划任务失败：${started.out || "schtasks 无输出"}` };
    }
    // 与 scheduled-restart 相同：/run 后即可删除任务定义，已启动的实例继续执行。
    const deleted = run("schtasks", ["/delete", "/tn", name, "/f"]);
    return {
      ok: true,
      taskName: name,
      msg: "已交给系统计划任务独立执行（环境变量随 0600 配置文件传递）",
      ...(deleted.ok
        ? {}
        : {
            warning: `计划任务 ${name} 未能立即删除；编排器会拒绝重复执行，也可手动 schtasks /delete /tn ${name} /f`,
          }),
    };
  }

  if (platform === "linux") {
    const name = `wemind-apply-${plan.id}`;
    const args = ["--user", `--unit=${name}`, "--collect", "--", opts.nodePath, files.script];
    const r = run("systemd-run", args);
    if (r.ok) return { ok: true, taskName: name, msg: "已交给 systemd 独立进程执行" };
    // systemd --user 不可用（容器/无总线）时退到 detached 进程。
    const detached = deps.spawnDetached ?? defaultSpawnDetached;
    if (detached(opts.nodePath, files.script, root)) {
      return {
        ok: true,
        msg: "systemd-run 不可用，已改为脱离父进程执行",
        warning: `systemd-run 失败：${r.out || "无输出"}`,
      };
    }
    return { ok: false, msg: `systemd-run 失败且无法创建独立进程：${r.out || "无输出"}` };
  }

  // macOS 等 POSIX：detached + setsid 脱离。
  const detached = deps.spawnDetached ?? defaultSpawnDetached;
  if (detached(opts.nodePath, files.script, root)) {
    return { ok: true, msg: "已创建脱离父进程的后台任务" };
  }
  return {
    ok: false,
    msg: `${platform} 上无法创建独立后台进程，请手动执行 wemind _apply ${plan.id}`,
  };
}

function defaultSpawnDetached(nodePath: string, scriptPath: string, root: string): boolean {
  try {
    if (!fs.existsSync(nodePath) || !fs.existsSync(scriptPath)) return false;
    const child = spawn(nodePath, [scriptPath], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, WEMIND_HOME: root },
    });
    child.on("error", () => undefined);
    child.unref();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}
