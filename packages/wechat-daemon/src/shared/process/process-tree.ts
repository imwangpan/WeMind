import { spawnSync } from "node:child_process";
import fs from "node:fs";

import { resolvePowerShell } from "./powershell.js";

const MAX_ANCESTOR_DEPTH = 64;
const WINDOWS_PREFIX = "WEMIND|";

/**
 * 沿父进程链向上走，返回所有祖先 pid（不含自己）。
 * parentOf 缺项、非法值或成环时停止，最多走 maxDepth 层。
 */
export function walkAncestors(
  pid: number,
  parentOf: ReadonlyMap<number, number>,
  maxDepth: number = MAX_ANCESTOR_DEPTH,
): number[] {
  const out: number[] = [];
  const seen = new Set<number>([pid]);
  let current = pid;
  for (let i = 0; i < maxDepth; i += 1) {
    const parent = parentOf.get(current);
    if (typeof parent !== "number" || !Number.isInteger(parent) || parent <= 0 || seen.has(parent))
      break;
    seen.add(parent);
    out.push(parent);
    current = parent;
  }
  return out;
}

/** 解析 Windows CIM 输出 `WEMIND|<pid>|<ppid>`，得到 pid→ppid 映射。 */
export function parseWindowsProcessTable(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(WINDOWS_PREFIX)) continue;
    const parts = line.slice(WINDOWS_PREFIX.length).split("|");
    if (parts.length !== 2) continue;
    const pid = Number(parts[0].trim());
    const ppid = Number(parts[1].trim());
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    out.set(pid, ppid);
  }
  return out;
}

/** 解析 `ps -A -o pid=,ppid=` 输出。 */
export function parsePsProcessTable(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const raw of stdout.split(/\r?\n/)) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    out.set(pid, ppid);
  }
  return out;
}

/**
 * 解析 Linux `/proc/<pid>/stat`：`<pid> (<comm>) <state> <ppid> ...`。
 * comm 可能包含空格和括号，所以从最后一个 `)` 后取字段而不是按空格切整行。
 */
export function parseLinuxStat(pid: number, raw: string): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const end = raw.lastIndexOf(")");
  if (end < 0) return null;
  const fields = raw
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  // fields[0]=state, fields[1]=ppid
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

function collectParentMap(): Map<number, number> {
  try {
    if (process.platform === "win32") {
      // 与进程身份校验共用同一套 PowerShell 解析（系统自带 5.1 缺失时回退 pwsh）。
      const ps = resolvePowerShell();
      if (!ps.ok) return new Map();
      const script =
        'Get-CimInstance Win32_Process | ForEach-Object { "WEMIND|$($_.ProcessId)|$($_.ParentProcessId)" }';
      const r = spawnSync(ps.exe, ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseWindowsProcessTable(r.stdout ?? "");
    }
    if (process.platform === "linux") {
      try {
        const map = new Map<number, number>();
        for (const name of fs.readdirSync("/proc")) {
          if (!/^\d+$/.test(name)) continue;
          const pid = Number(name);
          try {
            const ppid = parseLinuxStat(pid, fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
            if (ppid !== null) map.set(pid, ppid);
          } catch {
            /* 进程刚好消失或无权读取：跳过该 pid */
          }
        }
        if (map.size > 0) return map;
      } catch {
        /* 没有 /proc 时退回 ps */
      }
    }
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    return parsePsProcessTable(r.stdout ?? "");
  } catch {
    // 查不到父链时返回空表：调用方只会因此无法确认执行者身份（更保守），不会误排除任务。
    return new Map();
  }
}

/** 当前（或指定）进程的所有祖先 pid；查询失败返回空数组。 */
export function ancestorPids(pid: number = process.pid): number[] {
  if (!Number.isInteger(pid) || pid <= 0) return [];
  return walkAncestors(pid, collectParentMap());
}
