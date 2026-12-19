import { spawnSync, type ChildProcess } from "node:child_process";
import { isAlive } from "./proc-identity.js";

/**
 * 杀进程的统一入口：单看「进程 + 进程树」两件事，所有调用方（brain / worker / 探针 / 停 daemon）共用。
 *
 * Windows 用 `taskkill /T /F`，它自己会走进程树；POSIX 的 `kill()` 只结束目标本身，
 * 拉起的孙进程会继承 stdio 继续占着管道，所以要先收集后代再整棵树一起杀。
 *
 * 两个入口的等待策略不同：
 * - `killChildProcess()` 给 ACP 的回合重置 / 进程重建 / 探针收尾用。ACP 回合无法优雅取消，
 *   直接 SIGKILL 整棵树，不在热路径上等 SIGTERM 宽限期；
 * - `killProcessTrees()` 给 `wemind stop` 等需要给进程清理机会的路径用，先 SIGTERM，
 *   800ms 后仍存活的再 SIGKILL。
 *
 * POSIX 的 ACP 子进程由 `AcpProcess` 显式以 `detached: true` 调 `spawnAgent()` 启动，自成一个进程组。
 * `killChildProcess()` 对这些进程直接向 `-pid` 发信号，不再同步跑 `ps` 收集后代，
 * 也不会有「先拍快照、杀之前又派生」的竞态；未标记的普通子进程仍走快照树杀兜底。
 */

/** 只依赖 pid/kill 的最小接口：真实子进程、测试替身都能传。 */
export type KillableChild = Pick<ChildProcess, "pid" | "kill">;

/** 由 `spawnAgent()` 在 POSIX 上对 `detached: true` 的子进程标记：它是独立进程组的 leader。 */
const processGroupChildren = new WeakSet<object>();

/** 标记子进程为进程组 leader；由 `spawnAgent()` 在 POSIX 上调用。 */
export function markProcessGroup(child: object): void {
  processGroupChildren.add(child);
}

/** 仅单测用：确认子进程是否被标记为进程组 leader。 */
export function isProcessGroupChild(child: object): boolean {
  return processGroupChildren.has(child);
}

export type KillTreeOptions = {
  /** 仅单测用：替换平台判断。 */
  platform?: NodeJS.Platform;
  /** 仅单测用：替换 taskkill 调用，返回是否成功。 */
  taskkill?: (pid: number) => boolean;
  /** 仅单测用：替换进程探活。 */
  alive?: (pid: number | null | undefined) => boolean;
  /** 仅单测用：替换后代收集。 */
  descendants?: (pid: number) => number[];
  /** 仅单测用：替换发信号（默认 `process.kill`），方便用假 pid 测树杀顺序。 */
  signal?: (pid: number, signal: NodeJS.Signals) => void;
  /** 仅单测用：替换 SIGTERM 后的等待，避免真睡、也避免假 pid 永远探活为真时卡住。 */
  sleep?: (ms: number) => void;
  /** 仅单测用：覆盖是否按进程组杀（默认看 `spawnAgent` 的标记）。 */
  processGroup?: boolean;
  /** SIGTERM 后的等待时间；0 = 直接 SIGKILL。`killChildProcess` 默认 0，`killProcessTrees` 默认 800ms。 */
  graceMs?: number;
};

const TERM_GRACE_MS = 800;
const TERM_POLL_MS = 50;

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function defaultTaskkill(pid: number): boolean {
  const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true, // 避免瞬时闪出控制台窗口
  });
  return result.status === 0;
}

/**
 * 向进程组发信号（POSIX）。
 *
 * 返回是否成功把信号交给内核；失败（组已不存在 / 无权限）时由调用方兜底 `child.kill()`。
 * `graceMs > 0` 时沿用 SIGTERM→等待→SIGKILL 的语义，供非热路径复用。
 */
function killProcessGroup(pid: number, opts: KillTreeOptions): boolean {
  const signal =
    opts.signal ??
    ((p: number, sig: NodeJS.Signals) => {
      process.kill(p, sig);
    });
  const send = (sig: NodeJS.Signals): boolean => {
    try {
      signal(-pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  const graceMs = Math.max(0, opts.graceMs ?? 0);
  if (graceMs === 0) return send("SIGKILL");
  if (!send("SIGTERM")) return false;
  const wait = opts.sleep ?? sleepSync;
  const alive = opts.alive;
  const groupAlive = (): boolean => {
    if (alive) return alive(pid);
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let waited = 0; waited < graceMs; waited += TERM_POLL_MS) {
    if (!groupAlive()) return true;
    wait(TERM_POLL_MS);
  }
  if (!groupAlive()) return true;
  return send("SIGKILL");
}

/**
 * 结束一个 ACP 子进程（连带它的进程树）。
 *
 * `taskkill` 失败（权限、进程刚退出、测试替身没有 pid）时再用 Node 的 `kill()` 兜一次底；
 * 管道由调用方决定是否 destroy——这里只负责进程。
 */
export function killChildProcess(
  child: KillableChild | null | undefined,
  opts: KillTreeOptions = {},
): void {
  if (!child) return;
  const platform = opts.platform ?? process.platform;
  const taskkill = opts.taskkill ?? defaultTaskkill;
  let killed = false;
  try {
    if (platform === "win32" && child.pid) {
      killed = taskkill(child.pid);
    } else if (platform !== "win32" && child.pid) {
      // POSIX 的 child.kill() 只结束直接子进程，孙进程会带着继承的 stdio 活下来（管道永远不关）。
      // ACP 子进程由 spawnAgent 以独立进程组启动，直接杀 -pid 可原子带走整组（含杀之前刚派生的后代）；
      // 未标记的普通子进程仍用快照树杀兜底。`wemind stop` 才走 SIGTERM→等待→SIGKILL。
      const useGroup = opts.processGroup ?? processGroupChildren.has(child);
      if (useGroup) {
        killed = killProcessGroup(child.pid, { ...opts, graceMs: opts.graceMs ?? 0 });
      } else {
        killProcessTrees([child.pid], { ...opts, graceMs: opts.graceMs ?? 0 });
        killed = true;
      }
    } else {
      child.kill("SIGKILL");
      killed = true;
    }
  } catch {
    /* 已退出 / 无权限：继续兜底 */
  }
  if (!killed) {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
  }
}

/**
 * 某 pid 的全部后代（POSIX）。Windows 不需要——`taskkill /T` 自己会走进程树。
 * 用 `ps -A -o pid=,ppid=` 一次取全表再在内存里建树，比逐层 `pgrep -P` 少起进程。
 */
export function descendantPids(pid: number): number[] {
  try {
    // procps（Linux）与 BSD/macOS 的 ps 都认 `-A`；个别精简环境（BusyBox）只有 `-e`，故兜底一次。
    const psArgs = [
      ["-A", "-o", "pid=,ppid="],
      ["-e", "-o", "pid=,ppid="],
    ];
    let stdout = "";
    for (const args of psArgs) {
      const r = spawnSync("ps", args, { encoding: "utf8", timeout: 5000 });
      if (r.status === 0 && r.stdout) {
        stdout = r.stdout;
        break;
      }
    }
    const childrenOf = new Map<number, number[]>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!m) continue;
      const child = Number(m[1]);
      const parent = Number(m[2]);
      const bucket = childrenOf.get(parent);
      if (bucket) bucket.push(child);
      else childrenOf.set(parent, [child]);
    }
    const out: number[] = [];
    const walk = (p: number): void => {
      for (const c of childrenOf.get(p) ?? []) {
        out.push(c);
        walk(c);
      }
    };
    walk(pid);
    return out;
  } catch {
    return [];
  }
}

/**
 * 杀一批 pid 及其整棵进程树。
 *
 * POSIX 先把所有目标的后代收集齐（同一时刻只发一轮信号、只等一次），
 * 避免多个目标共用子树时重复等待；Windows 逐个 `taskkill /T /F`。
 */
export function killProcessTrees(pids: number[], opts: KillTreeOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const alive = opts.alive ?? isAlive;
  const unique = [...new Set(pids.filter((p) => alive(p)))];
  if (!unique.length) return;
  if (platform === "win32") {
    const taskkill = opts.taskkill ?? defaultTaskkill;
    for (const pid of unique) {
      try {
        taskkill(pid);
      } catch {
        /* 已退出 / 无权限：其它目标继续 */
      }
    }
    return;
  }
  const descendants = opts.descendants ?? descendantPids;
  const signal =
    opts.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      process.kill(pid, sig);
    });
  // 先收集所有后代（按叶子优先排序：后出现的更深，反过来就是叶子先）
  const targets: number[] = [];
  for (const pid of unique) targets.push(...descendants(pid).reverse(), pid);
  const all = [...new Set(targets)].filter((p) => alive(p));
  const send = (pid: number, sig: NodeJS.Signals) => {
    try {
      signal(pid, sig);
    } catch {
      /* ignore */
    }
  };
  const graceMs = Math.max(0, opts.graceMs ?? TERM_GRACE_MS);
  if (graceMs === 0) {
    for (const pid of all) send(pid, "SIGKILL");
    return;
  }
  for (const pid of all) send(pid, "SIGTERM");
  // 给 SIGTERM 处理器一点时间；死得快就不必等满宽限期（`wemind stop` 等路径用）。
  const wait = opts.sleep ?? sleepSync;
  for (let waited = 0; waited < graceMs; waited += TERM_POLL_MS) {
    if (!all.some((pid) => alive(pid))) return;
    wait(TERM_POLL_MS);
  }
  for (const pid of all) {
    if (!alive(pid)) continue;
    send(pid, "SIGKILL");
  }
}

/** 杀单个 pid 及其整棵进程树（见 `killProcessTrees`）。 */
export function killProcessTree(pid: number, opts: KillTreeOptions = {}): void {
  killProcessTrees([pid], opts);
}
