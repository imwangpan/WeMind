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
    /* 查不到命令行时由调用方按未知进程保守拦截 */
  }
  return out;
}

function commandTokens(command) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function normalizeComparePath(value, win) {
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "");
  return win ? normalized.toLowerCase() : normalized;
}

function pathForms(value, win) {
  const forms = new Set([normalizeComparePath(value, win)]);
  try {
    forms.add(normalizeComparePath(fs.realpathSync.native(value), win));
  } catch {
    /* 文件/目录可能已删除，保留字面路径 */
  }
  return forms;
}

function pathWithin(candidate, base) {
  return candidate === base || candidate.startsWith(base.endsWith("/") ? `${base}/` : `${base}/`);
}

function distRoots(distDirs) {
  const roots = new Set([process.cwd()]);
  for (const dir of distDirs) {
    const abs = path.resolve(dir);
    // 只保留“相对路径可能的起点”；不要把 dist 自身当 cwd，否则任意相对路径都会误判为落在 dist 内。
    roots.add(path.dirname(abs)); // 包目录（命令写 dist/cli.js）
    roots.add(path.dirname(path.dirname(abs))); // packages 目录
    roots.add(path.resolve(abs, "../../..")); // 仓库根（命令写 packages/xxx/dist/cli.js）
  }
  return [...roots];
}

/** 命令行是否指向指定 dist 目录内（按路径边界、大小写/斜杠/软链接/相对路径归一化后比较）。 */
export function commandMatchesDist(command, distDirs) {
  if (!command) return false;
  const win = process.platform === "win32";
  const bases = distDirs.flatMap((dir) => [...pathForms(dir, win)]);
  if (!bases.length) return false;
  const roots = distRoots(distDirs);
  for (const rawToken of commandTokens(command)) {
    const token = rawToken.replace(/^--?[^=]+=/, "");
    if (!token || token.startsWith("-") || token === "node" || token === "node.exe") continue;
    const looksAbsolute = path.isAbsolute(token) || /^[a-zA-Z]:[\\/]/.test(token);
    const candidates = looksAbsolute ? [token] : roots.map((root) => path.resolve(root, token));
    for (const candidate of candidates) {
      for (const form of pathForms(candidate, win)) {
        if (bases.some((base) => pathWithin(form, base))) return true;
      }
    }
  }
  return false;
}

/**
 * 查看默认 ~/.wemind 下各账号的 daemon.pid / wrapper.pid / 控制桥 .bridge 是否有存活进程。
 * 传 `distDir`/`distDirs` 时只返回确实从该仓库产物运行的 daemon/watchdog（无法确认命令行时保守保留）。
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
    const pids = [];
    const daemonPid = readPid(path.join(dir, "daemon.pid"));
    if (daemonPid) pids.push({ pid: daemonPid, role: "daemon" });
    const wrapperPid = readPid(path.join(dir, "wrapper.pid"));
    if (wrapperPid) pids.push({ pid: wrapperPid, role: "watchdog" });
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, "control-out", ".bridge"), "utf8"));
      if (Number.isInteger(marker?.pid) && marker.pid > 0) {
        pids.push({ pid: marker.pid, role: "bridge" });
      }
    } catch {
      /* ignore */
    }
    for (const candidate of pids) {
      if (!pidAlive(candidate.pid)) continue;
      if (found.some((one) => one.pid === candidate.pid)) continue;
      found.push({ account: entry.name, pid: candidate.pid, role: candidate.role });
    }
  }
  const distDirs = opts.distDirs ?? (opts.distDir ? [opts.distDir] : []);
  if (!distDirs.length || !found.length) return found;

  const commands = commandLines(found.map((one) => one.pid));
  for (const one of found) one.command = commands.get(one.pid) ?? "";
  // 命令行查不到/为空无法确认来源，保守保留；确认是其它进程（如在别处 worktree 运行）才排除。
  return found.filter((one) => !one.command || commandMatchesDist(one.command, distDirs));
}

export function assertSafeOutput(
  outDir,
  env = process.env,
  distDir = path.resolve(process.cwd(), outDir),
) {
  // 只有写发布产物目录 dist 才危险；隔离目录（rebuild 的 .dist.next）不检查也不清 dist。
  // 归一化后按目录名判断，./dist、绝对路径、带尾斜杠等写法同样拦截。
  const resolvedOut = path.basename(path.resolve(process.cwd(), distDir || outDir));
  if (resolvedOut.toLowerCase() !== "dist") return;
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
    .map(
      (one) =>
        `${one.account}${one.role ? `/${one.role}` : ""}（pid ${one.pid}${one.command ? `：${one.command}` : "，命令行未知"}）`,
    )
    .join("、");
  throw new Error(
    `拒绝直接构建到 dist：检测到 WeMind 仍在从该目录运行（${list}）。` +
      "构建会清空/覆盖运行中的文件并让服务崩溃。源码更新请用 `wemind rebuild`；" +
      "或先 `wemind stop` 再手动构建；确定没有影响可设 WEMIND_ALLOW_LIVE_BUILD=1。",
  );
}
