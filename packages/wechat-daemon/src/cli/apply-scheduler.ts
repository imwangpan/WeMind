import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";

import { applyDir, type ApplyPlan } from "./apply-plan.js";
import { resolveCliEntryPath } from "../shared/cli-entry.js";
import { stableExecPath } from "../shared/launcher-env.js";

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
  "  try { fs.rmSync(configFile, { force: true }); } catch {}",
  '  try { fs.rmSync(path.join(dir, "run.cmd"), { force: true }); } catch {}',
  '  try { fs.rmSync(path.join(dir, "run.mjs"), { force: true }); } catch {}',
  '  process.stderr.write("WeMind apply runner: 无法读取 run.json: " + String(error) + "\\n");',
  "  process.exit(1);",
  "}",
  "try { fs.rmSync(configFile, { force: true }); } catch {}",
  'try { fs.rmSync(path.join(dir, "run.mjs"), { force: true }); } catch {}',
  'try { fs.rmSync(path.join(dir, "run.cmd"), { force: true }); } catch {}',
  "const root = cfg.root;",
  'const runCwd = typeof cfg.cwd === "string" && cfg.cwd ? cfg.cwd : cfg.root;',
  'const statusFile = path.join(dir, "status.json");',
  'const planFile = path.join(dir, "plan.json");',
  'const lockFile = path.join(root, "apply.lock");',
  'const logFile = path.join(dir, "apply.log");',
  "function log(line) {",
  '  try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\\n`, "utf8"); } catch {}',
  "}",
  "function readStatus() {",
  "  for (const f of [statusFile, statusFile + '.bak']) {",
  "    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}",
  "  }",
  "  return null;",
  "}",
  "  function writeStatusAtomic(value) {",
  '    const tmp = statusFile + "." + process.pid + ".tmp";',
  '    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\\n", { encoding: "utf8", mode: 0o600 });',
  '    try { fs.renameSync(tmp, statusFile); try { fs.rmSync(statusFile + ".bak", { force: true }); } catch {} return; } catch {}',
  '    const backup = statusFile + ".bak";',
  "    let moved = false;",
  "    try {",
  "      try { fs.rmSync(backup, { force: true }); } catch {}",
  "      if (fs.existsSync(statusFile)) { fs.renameSync(statusFile, backup); moved = true; }",
  "      fs.renameSync(tmp, statusFile);",
  "      if (moved) fs.rmSync(backup, { force: true });",
  "    } catch (error) {",
  "      if (moved && !fs.existsSync(statusFile)) { try { fs.renameSync(backup, statusFile); } catch {} }",
  "      try { fs.rmSync(tmp, { force: true }); } catch {}",
  "      throw error;",
  "    }",
  "  }",
  "  function writeStartupFailure(message) {",
  "    let status = readStatus();",
  '    if (status && typeof status === "object" && (status.finishedAt || status.state === "success" || status.state === "failed")) return;',
  "    if (status && status.recoveryRequired) return;",
  '    if (!status || typeof status !== "object" || typeof status.state !== "string" || status.id !== cfg.id) {',
  '      log("编排器启动失败且 status.json 缺失或损坏，保留更新锁等待恢复：" + message);',
  "      return;",
  "    }",
  '    const destructive = ["stopping", "swapping", "installing", "starting"].includes(status.state);',
  "    if (destructive) {",
  '      log("编排器启动失败但已进入破坏性阶段，保留更新锁等待恢复：" + message);',
  "      return;",
  "    }",
  "    const now = Date.now();",
  "    const out = {",
  "      id: cfg.id,",
  '      kind: cfg.kind ?? "rebuild",',
  '      state: "failed",',
  "      createdAt: typeof status.createdAt === 'number' ? status.createdAt : now,",
  "      updatedAt: now,",
  "      finishedAt: now,",
  '      message: "更新编排器启动失败：" + message,',
  "      errors: [message],",
  "    };",
  "    try { writeStatusAtomic(out); } catch (error) {",
  '      log("写入启动失败状态失败，保留更新锁等待恢复：" + String(error?.message ?? error));',
  "      return;",
  "    }",
  "    try {",
  '      const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));',
  "      if (lock && lock.id === cfg.id) fs.rmSync(lockFile, { force: true });",
  "    } catch {}",
  "  }",
  "function spawnRecovery() {",
  '  log("编排器异常退出，启动一次恢复执行");',
  '  const args = [...(cfg.execArgv ?? []), cfg.cliPath, "_apply", cfg.id];',
  "  let recovery;",
  "  try {",
  '    recovery = spawn(cfg.nodePath, args, { cwd: runCwd, env: { ...cfg.env, WEMIND_APPLY_RECOVERY: "1" }, stdio: "ignore", windowsHide: true });',
  "  } catch (error) {",
  '    log("无法启动恢复执行，保留更新锁等待下次恢复：" + String(error?.message ?? error));',
  "    process.exit(1);",
  "  }",
  '  recovery.on("error", (error) => {',
  '    log("恢复执行启动失败，保留更新锁等待下次恢复：" + String(error?.message ?? error));',
  "    process.exit(1);",
  "  });",
  '  recovery.on("exit", (rc, sig) => {',
  '    log("恢复执行退出 code=" + String(rc) + " signal=" + String(sig ?? ""));',
  "    process.exit(rc === 0 ? 0 : (rc ?? 1));",
  "  });",
  "}",
  'const args = [...(cfg.execArgv ?? []), cfg.cliPath, "_apply", cfg.id];',
  "let child;",
  "try {",
  '  child = spawn(cfg.nodePath, args, { cwd: runCwd, env: cfg.env, stdio: "ignore", windowsHide: true });',
  "} catch (error) {",
  '  writeStartupFailure("无法启动 " + cfg.nodePath + "：" + String(error?.message ?? error));',
  "  process.exit(1);",
  "}",
  "let settled = false;",
  'child.on("error", (error) => {',
  "  if (settled) return;",
  "  settled = true;",
  '  writeStartupFailure("无法启动 " + cfg.nodePath + "：" + String(error?.message ?? error));',
  "  process.exit(1);",
  "});",
  'for (const sig of ["SIGINT", "SIGTERM"]) {',
  "  process.once(sig, () => { try { child?.kill(sig); } catch {} });",
  "}",
  'child.on("exit", (code, signal) => {',
  "  if (settled) return;",
  "  settled = true;",
  "  if (code === 0) process.exit(0);",
  "  let st = null;",
  "  st = readStatus();",
  "  const terminal = Boolean(st && st.id === cfg.id && st.finishedAt && (st.state === 'failed' || st.state === 'success'));",
  "  if (terminal) {",
  "    if (st.recoveryRequired || st.rolledBack === false) process.exit(code ?? 1);",
  "    let lockMatches = false;",
  "    try { const lk = JSON.parse(fs.readFileSync(lockFile, 'utf8')); lockMatches = Boolean(lk && lk.id === cfg.id); } catch {}",
  "    if (!lockMatches) process.exit(code ?? 1);",
  "  }",
  "  // 编排器异常退出（含被杀/未写入终态/锁仍在）：不写 failed、不删 apply.lock；交给一次独立恢复执行，失败时保留锁等待下次。",
  "  spawnRecovery();",
  "  return;",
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

const RUNNER_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "WINDIR",
  "ComSpec",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

/** run.json 只需传递运行 WeMind/Node 必需的环境；避免把用户全量密钥环境写进 7 天保留的调度文件。 */
function runnerEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      RUNNER_ENV_KEYS.has(key) ||
      key.startsWith("WEMIND_") ||
      key.startsWith("WECHAT_") ||
      key.startsWith("ILINK_") ||
      key === "CLINE_PROVIDER" ||
      key === "CLINE_API_KEY"
    ) {
      env[key] = value;
    }
  }
  env.WEMIND_HOME = root;
  return env;
}

function writeRunnerFiles(
  dir: string,
  plan: ApplyPlan,
  opts: { nodePath: string; cliPath: string; root: string; cwd?: string; execArgv?: string[] },
): { script: string; config: string } {
  const script = path.join(dir, "run.mjs");
  const config = path.join(dir, "run.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(script, RUNNER_SCRIPT, { encoding: "utf8", mode: 0o644 });
  const data = {
    id: plan.id,
    kind: plan.kind,
    root: opts.root,
    cwd: opts.cwd ?? opts.root,
    nodePath: opts.nodePath,
    cliPath: opts.cliPath,
    execArgv: opts.execArgv ?? process.execArgv,
    env: runnerEnv(opts.root),
  };
  try {
    fs.writeFileSync(config, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    removeRunnerConfigs(config, script);
    throw error;
  }
  return { script, config };
}

function removeRunnerConfigs(...files: Array<string | undefined>): void {
  for (const file of files) {
    if (!file) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 把一次 apply 交给独立于 daemon 进程树的系统调度器执行。
 * 立即触发任务，真正的延迟由编排器自己 setTimeout（不依赖 timeout/系统休眠）。
 */
export function scheduleApply(
  plan: ApplyPlan,
  opts: { nodePath: string; cliPath: string; root?: string; cwd?: string; execArgv?: string[] } = {
    nodePath: stableExecPath(process.execPath),
    cliPath: resolveCliEntryPath(process.argv[1] ?? ""),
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
        "chcp 65001 >nul",
        'cd /d "%~dp0"',
        `${cmdQuote(opts.nodePath)} "%~dp0run.mjs"`,
        "set WEMIND_RC=%ERRORLEVEL%",
        'del "%~f0" >nul 2>&1',
        "exit /b %WEMIND_RC%",
        "",
      ].join("\r\n");
      fs.writeFileSync(file, script, "utf8");
    } catch (error) {
      removeRunnerConfigs(files.config, files.script, file);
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
    if (!created.ok) {
      removeRunnerConfigs(files.config, files.script, file);
      return { ok: false, msg: `登记计划任务失败：${created.out || "schtasks 无输出"}` };
    }
    const started = run("schtasks", ["/run", "/tn", name]);
    if (!started.ok) {
      run("schtasks", ["/delete", "/tn", name, "/f"]);
      removeRunnerConfigs(files.config, files.script, file);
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
    removeRunnerConfigs(files.config, files.script);
    return { ok: false, msg: `systemd-run 失败且无法创建独立进程：${r.out || "无输出"}` };
  }

  // macOS 等 POSIX：detached + setsid 脱离。
  const detached = deps.spawnDetached ?? defaultSpawnDetached;
  if (detached(opts.nodePath, files.script, root)) {
    return { ok: true, msg: "已创建脱离父进程的后台任务" };
  }
  removeRunnerConfigs(files.config, files.script);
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
      env: runnerEnv(root),
    });
    child.on("error", () => {
      try {
        const dir = path.dirname(scriptPath);
        for (const name of ["run.json", "run.mjs", "run.cmd"]) {
          try {
            fs.rmSync(path.join(dir, name), { force: true });
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
    });
    child.unref();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}
