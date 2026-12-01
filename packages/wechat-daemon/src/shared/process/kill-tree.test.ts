import { afterAll, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { isAlive } from "./proc-identity.js";
import {
  descendantPids,
  killChildProcess,
  killProcessTree,
  killProcessTrees,
} from "./kill-tree.js";

const isPosix = process.platform !== "win32";
const spawned: number[] = [];

afterAll(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
});

function fakeChild(pid?: number) {
  return { pid, kill: vi.fn() };
}

describe("killChildProcess", () => {
  it("POSIX 用 SIGKILL 结束直接子进程", () => {
    const child = fakeChild(1234);
    killChildProcess(child, { platform: "linux" });
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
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

describe("killProcessTrees", () => {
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

      // POSIX 路径先 SIGTERM、800ms 后再 SIGKILL；给内核回收一点时间。
      await new Promise((r) => setTimeout(r, 300));
      expect(isAlive(parentPid)).toBe(false);
      expect(isAlive(grandchildPid)).toBe(false);
    },
    20_000,
  );
});
