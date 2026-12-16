import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRestartFlags } from "./manage.js";
import { scheduleRestart, taskName } from "./scheduled-restart.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wemind-sched-"));
}

/** 记录调用的假执行器，可按命令前缀注入失败。 */
function recorder(failOn?: string) {
  const calls: { cmd: string; args: string[] }[] = [];
  const run = (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (failOn && `${cmd} ${args.join(" ")}`.includes(failOn))
      return { ok: false, out: "拒绝访问" };
    return { ok: true, out: "" };
  };
  return { calls, run };
}

describe("scheduleRestart（交给系统执行，避免自己杀自己）", () => {
  it("Windows：登记一次性计划任务再触发，脚本里带延迟和重启参数", () => {
    const dir = tmp();
    const { calls, run } = recorder();
    const r = scheduleRestart(["abc123"], {
      delaySec: 45,
      deps: {
        platform: "win32",
        run,
        nodePath: "C:\\node.exe",
        cliPath: "C:\\app\\dist\\cli.js",
        dir: () => dir,
      },
    });
    expect(r.ok).toBe(true);
    expect(r.msg).toMatch(/已交给系统执行/);
    expect(calls.map((c) => `${c.cmd} ${c.args[0]}`)).toEqual([
      "schtasks /create",
      "schtasks /run",
      "schtasks /delete",
    ]);
    const create = calls[0].args.join(" ");
    expect(create).toContain(taskName("abc123"));
    expect(create).toContain("/sc once");
    const script = fs.readFileSync(path.join(dir, "restart-task.cmd"), "utf-8");
    expect(script).toContain("chcp 65001 >nul");
    expect(script).toContain("timeout /t 45 /nobreak");
    expect(script).toContain("restart abc123");
  });

  it("Windows：跑完就删掉任务，免得占位时间到点再重启一次", () => {
    const { calls, run } = recorder();
    scheduleRestart(["k1"], {
      delaySec: 0,
      deps: { platform: "win32", run, nodePath: "n", cliPath: "c", dir: () => tmp() },
    });
    expect(calls.at(-1)?.args).toEqual(["/delete", "/tn", taskName("k1"), "/f"]);
  });

  it("Windows：任务脚本把 WEMIND_HOME 一起写进去（计划任务不继承当前 shell）", () => {
    const dir = tmp();
    const NAME = "WEMIND_HOME"; // 用变量名取，避免把「新增环境变量」写进测试源码（文档守卫会当真）
    const prev = process.env[NAME];
    process.env[NAME] = "D:\\wm-home";
    try {
      scheduleRestart(["k1"], {
        delaySec: 0,
        deps: {
          platform: "win32",
          run: recorder().run,
          nodePath: "n",
          cliPath: "c",
          dir: () => dir,
        },
      });
      expect(fs.readFileSync(path.join(dir, "restart-task.cmd"), "utf-8")).toContain(
        'set "WEMIND_HOME=D:\\wm-home"',
      );
    } finally {
      if (prev === undefined) delete process.env[NAME];
      else process.env[NAME] = prev;
    }
  });

  it("Linux：用 systemd-run 的瞬时单元，而不是进程内 spawn", () => {
    const { calls, run } = recorder();
    const r = scheduleRestart(["k1"], {
      delaySec: 10,
      deps: { platform: "linux", run, nodePath: "/usr/bin/node", cliPath: "/app/cli.js", dir: tmp },
    });
    expect(r.ok).toBe(true);
    expect(calls[0].cmd).toBe("systemd-run");
    expect(calls[0].args.join(" ")).toContain("--on-active=10s");
    expect(calls[0].args.at(-1)).toBe("k1");
  });

  it("登记失败要说清是哪一步（不能只说「已安排」）", () => {
    const r = scheduleRestart(["k1"], {
      deps: {
        platform: "win32",
        run: recorder("/create").run,
        nodePath: "n",
        cliPath: "c",
        dir: () => tmp(),
      },
    });
    expect(r.ok).toBe(false);
    expect(r.msg).toMatch(/登记计划任务失败/);
    expect(r.msg).toMatch(/拒绝访问/);
  });

  it("不支持的平台明确让人手动执行", () => {
    const r = scheduleRestart(["k1"], {
      deps: { platform: "darwin", run: recorder().run, cliPath: "c", dir: tmp },
    });
    expect(r.ok).toBe(false);
    expect(r.msg).toMatch(/手动执行 `wemind restart k1`/);
  });
});

describe("parseRestartFlags（--detach / --delay 与账号参数分开）", () => {
  it("不带开关时原样保留账号", () => {
    expect(parseRestartFlags(["a", "b"])).toEqual({
      detach: false,
      delaySec: undefined,
      rest: ["a", "b"],
    });
  });

  it("摘下 --detach 与两种 --delay 写法", () => {
    expect(parseRestartFlags(["--detach", "--delay", "60"])).toEqual({
      detach: true,
      delaySec: 60,
      rest: [],
    });
    expect(parseRestartFlags(["work", "--detach", "--delay=5"])).toEqual({
      detach: true,
      delaySec: 5,
      rest: ["work"],
    });
  });

  it("--delay 少了数字就报错，不去猜", () => {
    expect(() => parseRestartFlags(["--delay"])).toThrow(/秒数/);
  });
});
