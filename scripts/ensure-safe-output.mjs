/**
 * 防止把 `dist` 直接覆盖到正在运行的 WeMind 底下：运行中的 Node 进程会按需读取 chunk/依赖，
 * 构建工具还会先清空输出目录，结果是「正在回复的 daemon 突然崩掉」。
 *
 * 源码更新用 `wemind rebuild`（先构建到隔离目录再延迟替换）；手动构建/发布前先停服务，
 * 或在确认服务不在运行时设 `WEMIND_ALLOW_LIVE_BUILD=1` 跳过检查。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function readPid(file) {
  try {
    const n = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function commandLines(pids) {
  const out = new Map();
  if (!pids.length) return out;
  try {
    if (process.platform === "win32") {
      const filter = pids.map((pid) => `ProcessId=${pid}`).join(" OR ");
      const script = [
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
        `$rows = @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,CommandLine)`,
        "if ($rows.Count -gt 0) { $rows | ConvertTo-Json -Compress }",
      ].join("; ");
      let raw = "";
      for (const shell of ["pwsh", "powershell.exe"]) {
        try {
          raw = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
            encoding: "utf8",
            timeout: 8000,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          break;
        } catch {
          /* 优先 PowerShell 7；不可用时回退 Windows PowerShell */
        }
      }
      if (raw) {
        const data = JSON.parse(raw);
        for (const row of Array.isArray(data) ? data : [data]) {
          if (typeof row.ProcessId === "number" && typeof row.CommandLine === "string") {
            out.set(row.ProcessId, row.CommandLine);
          }
        }
      }
    } else if (process.platform === "linux") {
      for (const pid of pids) {
        try {
          const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
          if (cmd) out.set(pid, cmd);
        } catch {
          /* 进程可能已退出 */
        }
      }
    } else {
      for (const pid of pids) {
        try {
          const cmd = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
            encoding: "utf8",
            timeout: 3000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          if (cmd) out.set(pid, cmd);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 查不到命令行时由调用方决定保守策略 */
  }
  return out;
}

function samePathInCommand(command, distDir) {
  const candidates = [distDir];
  try {
    candidates.push(fs.realpathSync.native(distDir));
  } catch {
    /* 目录可能还没创建 */
  }
  const cmd = command.replace(/\\/g, "/");
  const win = process.platform === "win32";
  return candidates.some((candidate) => {
    const dir = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
    return win ? cmd.toLowerCase().includes(dir.toLowerCase()) : cmd.includes(dir);
  });
}

/**
 * 查看默认 ~/.wemind 下各账号的 daemon.pid / 控制桥 .bridge 是否有存活进程。
 * 传 `distDir`/`distDirs` 时只返回确实从该仓库产物运行的 daemon（避免在其它 worktree 构建时误报）。
 */
export function findRunningDaemons(
  root = process.env.WEMIND_HOME?.trim() || path.join(os.homedir(), ".wemind"),
  opts = {},
) {
  const found = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(root, entry.name);
    let pid = readPid(path.join(dir, "daemon.pid"));
    if (!pid) {
      try {
        const marker = JSON.parse(
          fs.readFileSync(path.join(dir, "control-out", ".bridge"), "utf8"),
        );
        if (typeof marker?.pid === "number") pid = marker.pid;
      } catch {
        /* ignore */
      }
    }
    if (pid && pidAlive(pid) && !found.some((one) => one.pid === pid)) {
      found.push({ account: entry.name, pid });
    }
  }
  const distDirs = opts.distDirs ?? (opts.distDir ? [opts.distDir] : []);
  if (!distDirs.length || !found.length) return found;

  const commands = commandLines(found.map((one) => one.pid));
  for (const one of found) one.command = commands.get(one.pid) ?? "";
  const known = found.filter((one) => one.command);
  if (!known.length) return found; // 无法识别命令行时保守拦截
  return known.filter((one) => distDirs.some((dir) => samePathInCommand(one.command, dir)));
}

export function assertSafeOutput(
  outDir,
  env = process.env,
  distDir = path.resolve(process.cwd(), outDir),
) {
  // 只有直接写发布产物 `dist` 才危险；隔离目录（rebuild 的 .dist.next）不检查也不清 dist。
  if (outDir !== "dist") return;
  if (env.WEMIND_ALLOW_LIVE_BUILD === "1") return;
  const distDirs = [distDir];
  const packagesDir = path.dirname(path.dirname(distDir));
  if (path.basename(packagesDir) === "packages") {
    // 例如 .../packages/wechat-mcp/dist：运行中的 daemon 也会占用同仓库 wechat-mcp 产物。
    for (const name of ["wechat-daemon", "wechat-mcp"]) {
      const sibling = path.join(packagesDir, name, "dist");
      if (!distDirs.includes(sibling)) distDirs.push(sibling);
    }
  }
  const running = findRunningDaemons(env.WEMIND_HOME?.trim() || undefined, { distDirs });
  if (!running.length) return;
  const list = running
    .map((one) => `${one.account}（pid ${one.pid}${one.command ? `：${one.command}` : ""}）`)
    .join("、");
  throw new Error(
    `拒绝直接构建到 dist：检测到 WeMind 仍在从该目录运行（${list}）。` +
      "构建会清空/覆盖运行中的文件并让服务崩溃。源码更新请用 `wemind rebuild`；" +
      "或先 `wemind stop` 再手动构建；确定没有影响可设 WEMIND_ALLOW_LIVE_BUILD=1。",
  );
}
