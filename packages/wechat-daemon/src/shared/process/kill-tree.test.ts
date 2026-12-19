import { afterAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { isAlive } from "./proc-identity.js";
import {
  descendantPids,
  isProcessGroupChild,
  killChildProcess,
  killProcessTree,
  killProcessTrees,
  markProcessGroup,
} from "./kill-tree.js";
import { spawnAgent } from "./spawn-agent.js";

const isPosix = process.platform !== "win32";
const spawned: number[] = [];
const detachedPids: number[] = [];

afterAll(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  for (const pid of detachedPids) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
});

function fakeChild(pid?: number) {
  return { pid, kill: vi.fn() };
}

describe("killChildProcess", () => {
  it("POSIX 走树杀：ACP 热路径直接叶子→根 SIGKILL，不等 SIGTERM", () => {
    const child = fakeChild(1234);
    const signals: Array<[number, NodeJS.Signals]> = [];
    const alive = new Set([1234, 200, 300]);
    killChildProcess(child, {
      platform: "linux",
      descendants: () => [200, 300], // 200 是子、300 是孙
      alive: (pid) => pid != null && alive.has(pid),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
      },
      sleep: () => {
        throw new Error("ACP 热路径不应等待");
      },
    });
    expect(signals).toEqual([
      [300, "SIGKILL"],
      [200, "SIGKILL"],
      [1234, "SIGKILL"],
    ]);
    // 不再只杀直接子进程（那样孙进程会带着管道活下来）
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("POSIX 进程组：对 -pid 直接 SIGKILL，不查 ps 也不调用 child.kill", () => {
    const child = fakeChild(1234);
    markProcessGroup(child);
    const signals: Array<[number, NodeJS.Signals]> = [];
    const descendants = vi.fn(() => {
      throw new Error("进程组路径不应查 ps");
    });
    killChildProcess(child, {
      platform: "linux",
      descendants,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
      },
      sleep: () => {
        throw new Error("ACP 热路径不应等待");
      },
    });
    expect(signals).toEqual([[-1234, "SIGKILL"]]);
    expect(descendants).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("POSIX 进程组传 graceMs 时对整组 SIGTERM，宽限期后再 SIGKILL", () => {
    const child = fakeChild(1234);
    markProcessGroup(child);
    const signals: Array<[number, NodeJS.Signals]> = [];
    killChildProcess(child, {
      platform: "linux",
      alive: () => true,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
      },
      graceMs: 800,
      sleep: () => {},
    });
    expect(signals).toEqual([
      [-1234, "SIGTERM"],
      [-1234, "SIGKILL"],
    ]);
  });

  it("POSIX 传 graceMs 时仍可走 SIGTERM→SIGKILL（供需要宽限期的调用方）", () => {
    const child = fakeChild(1234);
    const alive = new Set([1234, 200]);
    const signals: Array<[number, NodeJS.Signals]> = [];
    killChildProcess(child, {
      platform: "linux",
      descendants: () => [200],
      alive: (pid) => pid != null && alive.has(pid),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === "SIGTERM") alive.delete(pid);
      },
      graceMs: 800,
      sleep: () => {},
    });
    expect(signals).toEqual([
      [200, "SIGTERM"],
      [1234, "SIGTERM"],
    ]);
  });

  it("Windows 优先 taskkill /T /F（整棵进程树）", () => {
    const child = fakeChild(1234);
    const taskkill = vi.fn(() => true);
    killChildProcess(child, { platform: "win32", taskkill });
    expect(taskkill).toHaveBeenCalledWith(1234);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("taskkill 失败或抛错时用 Node 的 kill 兜底", () => {
    const failed = fakeChild(1234);
    killChildProcess(failed, { platform: "win32", taskkill: () => false });
    expect(failed.kill).toHaveBeenCalledTimes(1);

    const thrown = fakeChild(5678);
    killChildProcess(thrown, {
      platform: "win32",
      taskkill: () => {
        throw new Error("access denied");
      },
    });
    expect(thrown.kill).toHaveBeenCalledTimes(1);
  });

  it("测试替身没有 pid 时直接走 kill，不调 taskkill", () => {
    const child = fakeChild(undefined);
    const taskkill = vi.fn(() => true);
    killChildProcess(child, { platform: "win32", taskkill });
    expect(taskkill).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("空值不抛", () => {
    expect(() => killChildProcess(null)).not.toThrow();
    expect(() => killChildProcess(undefined)).not.toThrow();
  });
});

it.skipIf(!isPosix)(
  "spawnAgent 以独立进程组启动，killChildProcess 连孙进程一起结束",
  async () => {
    const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", \`
          const { spawn } = require("node:child_process");
          const grand = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
          process.stdout.write(String(grand.pid));
          setTimeout(() => {}, 60000);
        \`], { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.on("data", (d) => process.stdout.write(d));
        setTimeout(() => {}, 60000);
      `;
    const parent = spawnAgent(
      { bin: process.execPath, args: ["-e", script], shell: false },
      { env: { ...process.env, NODE_OPTIONS: "" }, detached: true },
    );
    if (parent.pid) {
      spawned.push(parent.pid);
      detachedPids.push(parent.pid);
    }
    expect(isProcessGroupChild(parent)).toBe(true);

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("没拿到孙进程 pid")), 10_000);
      parent.stdout.on("data", (d) => {
        buf += d.toString();
        const n = Number.parseInt(buf, 10);
        if (Number.isInteger(n) && n > 0) {
          clearTimeout(timer);
          resolve(n);
        }
      });
      parent.on("error", reject);
    });
    spawned.push(grandchildPid);

    const parentPid = parent.pid as number;
    expect(isAlive(parentPid)).toBe(true);
    expect(descendantPids(parentPid)).toContain(grandchildPid);

    killChildProcess(parent);

    await new Promise((r) => setTimeout(r, 300));
    expect(isAlive(parentPid)).toBe(false);
    expect(isAlive(grandchildPid)).toBe(false);
  },
  20_000,
);

it.skipIf(!isPosix)(
  "killChildProcess 也连孙进程一起结束",
  async () => {
    // 父 → 子 → 孙；父把子的 pid 打到 stdout，子再把孙的 pid 打出来
    const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", \`
          const { spawn } = require("node:child_process");
          const grand = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
          process.stdout.write(String(grand.pid));
          setTimeout(() => {}, 60000);
        \`], { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.on("data", (d) => process.stdout.write(d));
        setTimeout(() => {}, 60000);
      `;
    const parent = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (parent.pid) spawned.push(parent.pid);

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("没拿到孙进程 pid")), 10_000);
      parent.stdout.on("data", (d) => {
        buf += d.toString();
        const n = Number.parseInt(buf, 10);
        if (Number.isInteger(n) && n > 0) {
          clearTimeout(timer);
          resolve(n);
        }
      });
      parent.on("error", reject);
    });
    spawned.push(grandchildPid);

    const parentPid = parent.pid as number;
    expect(isAlive(parentPid)).toBe(true);
    expect(descendantPids(parentPid)).toContain(grandchildPid);

    killChildProcess(parent);

    // 直接 SIGKILL 后给内核回收一点时间。
    await new Promise((r) => setTimeout(r, 300));
    expect(isAlive(parentPid)).toBe(false);
    expect(isAlive(grandchildPid)).toBe(false);
  },
  20_000,
);

describe("killProcessTrees", () => {
  it("POSIX 默认先 SIGTERM，宽限期后补 SIGKILL", () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    const alive = new Set([11, 200]);
    killProcessTrees([11], {
      platform: "linux",
      descendants: () => [200],
      alive: (pid) => pid != null && alive.has(pid),
      signal: (pid, sig) => {
        signals.push([pid, sig]);
      },
      sleep: () => {},
    });
    expect(signals).toEqual([
      [200, "SIGTERM"],
      [11, "SIGTERM"],
      [200, "SIGKILL"],
      [11, "SIGKILL"],
    ]);
  });

  it("graceMs=0 时直接 SIGKILL", () => {
    const signals: Array<[number, NodeJS.Signals]> = [];
    killProcessTrees([11], {
      platform: "linux",
      descendants: () => [200],
      alive: () => true,
      signal: (pid, sig) => {
        signals.push([pid, sig]);
      },
      graceMs: 0,
    });
    expect(signals).toEqual([
      [200, "SIGKILL"],
      [11, "SIGKILL"],
    ]);
  });

  it("Windows 对每个存活 pid 各调一次 taskkill，并跳过已死/重复的", () => {
    const taskkill = vi.fn((_pid: number) => true);
    killProcessTrees([11, 11, 22, 33], {
      platform: "win32",
      taskkill,
      alive: (pid) => pid !== 33,
    });
    expect(taskkill.mock.calls.map(([pid]) => pid)).toEqual([11, 22]);
  });

  it("没有存活目标时什么都不做", () => {
    const taskkill = vi.fn(() => true);
    killProcessTrees([1, 2], { platform: "win32", taskkill, alive: () => false });
    expect(taskkill).not.toHaveBeenCalled();
  });

  it.skipIf(!isPosix)(
    "POSIX 连孙进程一起结束（不是只杀直接子进程）",
    async () => {
      // 父 → 子 → 孙；父把子的 pid 打到 stdout，子再把孙的 pid 打出来
      const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", \`
          const { spawn } = require("node:child_process");
          const grand = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
          process.stdout.write(String(grand.pid));
          setTimeout(() => {}, 60000);
        \`], { stdio: ["ignore", "pipe", "ignore"] });
        child.stdout.on("data", (d) => process.stdout.write(d));
        setTimeout(() => {}, 60000);
      `;
      const parent = spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (parent.pid) spawned.push(parent.pid);

      const grandchildPid = await new Promise<number>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("没拿到孙进程 pid")), 10_000);
        parent.stdout.on("data", (d) => {
          buf += d.toString();
          const n = Number.parseInt(buf, 10);
          if (Number.isInteger(n) && n > 0) {
            clearTimeout(timer);
            resolve(n);
          }
        });
        parent.on("error", reject);
      });
      spawned.push(grandchildPid);

      const parentPid = parent.pid as number;
      expect(isAlive(parentPid)).toBe(true);
      expect(descendantPids(parentPid).length).toBeGreaterThan(0);

      killProcessTree(parentPid);

      // `killProcessTrees` 默认先 SIGTERM、800ms 后再 SIGKILL；给内核回收一点时间。
      await new Promise((r) => setTimeout(r, 300));
      expect(isAlive(parentPid)).toBe(false);
      expect(isAlive(grandchildPid)).toBe(false);
    },
    20_000,
  );
});
