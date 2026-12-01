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

function fakeSpawn(pid = 4242) {
  return vi.fn(() => ({
    pid,
    once: vi.fn(),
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

  it("wrapper 活着但 daemon.pid 一直没出现 → 超时报「没有起来」", () => {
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
    expect(r.msg).toContain("没有起来");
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
