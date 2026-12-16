import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 为什么要测：`start` 现在**只启动**（不再先停），所以「已经在跑就别重复起」和
 * 「pid 活着但查不到命令行就拒绝启动」这两条守门规则，直接决定会不会出现两个 daemon
 * 抢同一个 bot token（互相吞消息）。这里锁住 `existingDaemon` 的判定与 `startDaemon` 的早退分支。
 *
 * 只测「在 spawn 之前就返回」的路径：真的拉起进程是 watchdog/PM2 的事，不在单测范围。
 */

const procIdentity = vi.hoisted(() => ({
  isAlive: vi.fn(),
  commandLines: vi.fn(),
  identifyProcess: vi.fn(),
}));

vi.mock("../shared/process/proc-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/process/proc-identity.js")>();
  // 只替换「查进程」的三件事，CLI_PID_MARKERS 等常量保持真值
  return {
    ...actual,
    isAlive: procIdentity.isAlive,
    commandLines: procIdentity.commandLines,
    identifyProcess: procIdentity.identifyProcess,
  };
});

let home: string;
let out: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-lifecycle-"));
  process.env.WEMIND_HOME = home;
  vi.resetModules();
  procIdentity.isAlive.mockReset();
  procIdentity.commandLines.mockReset();
  procIdentity.commandLines.mockReturnValue({ lines: new Map(), error: null });
  procIdentity.identifyProcess.mockReset();
  out = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env.WEMIND_HOME;
});

/** 该账号目录下写一个 pid 文件（模拟上次运行留下的锁）。 */
function writePid(name: string, pid: number): void {
  fs.mkdirSync(path.join(home, "acct"), { recursive: true });
  fs.writeFileSync(path.join(home, "acct", name), String(pid));
}

async function load() {
  return await import("./process-lifecycle.js");
}

describe("existingDaemon（start 的「已在运行」判定）", () => {
  it("没有任何 pid 文件 → null", async () => {
    const { existingDaemon } = await load();
    expect(existingDaemon("acct")).toBeNull();
  });

  it("pid 活着且命令行确认是本程序 → 返回 pid", async () => {
    writePid("daemon.pid", 4242);
    procIdentity.isAlive.mockReturnValue(true);
    procIdentity.identifyProcess.mockReturnValue("ours");
    const { existingDaemon } = await load();
    expect(existingDaemon("acct")).toEqual({ pid: 4242, unknown: false });
  });

  it("pid 活着但查不到命令行 → unknown（fail-closed）", async () => {
    writePid("wrapper.pid", 5151);
    procIdentity.isAlive.mockReturnValue(true);
    procIdentity.identifyProcess.mockReturnValue("unknown");
    const { existingDaemon } = await load();
    expect(existingDaemon("acct")).toEqual({ pid: 5151, unknown: true });
  });

  it("pid 被别的进程复用了（命令行对不上）→ 当作没在运行", async () => {
    writePid("daemon.pid", 6161);
    procIdentity.isAlive.mockReturnValue(true);
    procIdentity.identifyProcess.mockReturnValue("other");
    const { existingDaemon } = await load();
    expect(existingDaemon("acct")).toBeNull();
  });
});

describe("resolveDaemonCliPath（源码 tsx 调用更新时启动构建产物）", () => {
  it("src/cli.ts 映射到同包的 dist/cli.js", async () => {
    const { resolveDaemonCliPath } = await load();
    const src = path.resolve("repo", "packages", "wechat-daemon", "src", "cli.ts");
    const dist = path.resolve("repo", "packages", "wechat-daemon", "dist", "cli.js");
    expect(resolveDaemonCliPath(src)).toBe(dist);
    expect(
      resolveDaemonCliPath(path.resolve("repo", "packages", "wechat-daemon", "src", "cli.mts")),
    ).toBe(dist);
  });

  it("dist/cli.js 保持原路径不变", async () => {
    const { resolveDaemonCliPath } = await load();
    const dist = path.resolve("repo", "packages", "wechat-daemon", "dist", "cli.js");
    expect(resolveDaemonCliPath(dist)).toBe(dist);
  });
});

describe("startDaemon 早退分支（都在 spawn 之前返回）", () => {
  it("已在运行：不重复启动，提示用 restart/stop", async () => {
    writePid("daemon.pid", 4242);
    procIdentity.isAlive.mockReturnValue(true);
    procIdentity.identifyProcess.mockReturnValue("ours");
    const { startDaemon } = await load();
    const r = startDaemon("acct");
    expect(r).toMatchObject({ ok: true, already: true });
    expect(r.msg).toContain("已经在运行（pid 4242）");
    expect(r.msg).toContain("wemind restart acct");
    expect(r.msg).toContain("wemind stop acct");
    // 「已在运行」由调用方打印（start 与 start --all 措辞不同），这里不应自己写 stdout
    expect(out.join("")).toBe("");
  });

  it("pid 活着但命令行未知：拒绝启动并置失败退出码（避免双开抢 token）", async () => {
    writePid("daemon.pid", 5151);
    procIdentity.isAlive.mockReturnValue(true);
    procIdentity.identifyProcess.mockReturnValue("unknown");
    const { startDaemon } = await load();
    const r = startDaemon("acct");
    expect(r.ok).toBe(false);
    expect(r.msg).toContain("查不到它的命令行");
    expect(r.msg).toContain("wemind stop acct");
    expect(process.exitCode).toBe(1);
  });
});
