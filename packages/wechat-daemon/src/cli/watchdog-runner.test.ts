import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { nextRestartBudget, watchdogStart } from "./watchdog-runner.js";

const tmpDirs: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-watchdog-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs.length = 0;
});

function fakeSpawn(pid = 4242, spawnError?: Error) {
  return vi.fn(() => ({
    pid,
    once: vi.fn((event: string, cb: (error: Error) => void) => {
      if (event === "error" && spawnError) cb(spawnError);
    }),
    unref: vi.fn(),
  })) as unknown as typeof import("node:child_process").spawn;
}

describe("nextRestartBudget（后台守护进程的重启上限）", () => {
  it("短暂运行就崩 → 连续计数；超过上限停止重拉", () => {
    expect(nextRestartBudget(0, 1000, 2)).toEqual({ crashes: 1, stop: false });
    expect(nextRestartBudget(1, 1000, 2)).toEqual({ crashes: 2, stop: false });
    expect(nextRestartBudget(2, 1000, 2)).toEqual({ crashes: 3, stop: true });
  });

  it("这次跑满 10 分钟视为稳定 → 计数清零后再从 1 开始", () => {
    expect(nextRestartBudget(50, 10 * 60 * 1000, 50)).toEqual({ crashes: 1, stop: false });
  });

  it("默认上限 50（与 pm2 对齐）", () => {
    expect(nextRestartBudget(49, 0).stop).toBe(false);
    expect(nextRestartBudget(50, 0).stop).toBe(true);
  });
});

describe("watchdogStart（等 daemon.pid，不只看 wrapper 存活）", () => {
  it("daemon.pid 出现且 pid 存活才报已启动", () => {
    const dir = tmpDir();
    let clock = 0;
    const wait = vi.fn(() => {
      clock += 100;
      fs.writeFileSync(path.join(dir, "daemon.pid"), "777", "utf-8");
    });
    const r = watchdogStart("acct", "/cli.js", {
      dir,
      spawn: fakeSpawn(),
      alive: (pid) => pid === 4242 || pid === 777,
      wait,
      now: () => clock,
      timeoutMs: 1000,
    });
    expect(r.ok).toBe(true);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(r.msg).toContain("pid 4242");
    expect(r.msg).toContain(path.join(dir, "daemon.log"));
  });

  it("wrapper 活着但 daemon.pid 一直没出现 → 说清只是还没就绪，不冒充启动失败", () => {
    const dir = tmpDir();
    let clock = 0;
    const r = watchdogStart("acct", "/cli.js", {
      dir,
      spawn: fakeSpawn(),
      alive: (pid) => pid === 4242, // wrapper 存活，但 daemon 没写 pid
      wait: () => {
        clock += 100;
      },
      now: () => clock,
      timeoutMs: 300,
    });
    expect(r.ok).toBe(false);
    expect(r.msg).toContain("还没等到它就绪");
    expect(r.msg).toContain("wemind list");
    expect(r.msg).toContain(path.join(dir, "daemon.log"));
  });

  it("spawn 报错 → 直接说没能启动，并带出原因", () => {
    const dir = tmpDir();
    const r = watchdogStart("acct", "/cli.js", {
      dir,
      spawn: fakeSpawn(4242, new Error("ENOENT")),
      alive: () => true,
      wait: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.msg).toContain("没能启动后台进程");
    expect(r.msg).toContain("ENOENT");
    expect(r.msg).toContain(path.join(dir, "daemon.log"));
  });

  it("wrapper 启动后很快退出 → 如实说早退，不让人空等 10 秒", () => {
    const dir = tmpDir();
    const r = watchdogStart("acct", "/cli.js", {
      dir,
      spawn: fakeSpawn(4242),
      alive: () => false,
      wait: () => {},
    });
    expect(r.ok).toBe(false);
    expect(r.msg).toContain("启动后很快退出了");
    expect(r.msg).toContain(path.join(dir, "daemon.log"));
  });

  it("daemon.pid 已经写好（daemon 抢先启动）时不空等", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "daemon.pid"), "777", "utf-8");
    const wait = vi.fn();
    const r = watchdogStart("acct", "/cli.js", {
      dir,
      spawn: fakeSpawn(),
      alive: (pid) => pid === 4242 || pid === 777,
      wait,
      timeoutMs: 1000,
    });
    expect(r.ok).toBe(true);
    expect(wait).not.toHaveBeenCalled();
  });
});
