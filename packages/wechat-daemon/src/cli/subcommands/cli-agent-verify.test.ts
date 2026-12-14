import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * `agent verify` 的四步编排 + 日志核对顺序。
 *
 * 真机四步在演练台里跑过（见 docs/审查与质量记录），这里锁住的是纯编排逻辑：
 * 哪一步失败就停、日志缺行算红、WECHAT_DATA_DIR 指向未登记目录时不回落到真实默认账号。
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-verify-"));
const prevHome = process.env.WEMIND_HOME;

let cmdAgentVerify!: typeof import("./cli-agent-verify.js").cmdAgentVerify;
let checkWorkerLog!: typeof import("./cli-agent-verify.js").checkWorkerLog;

beforeAll(async () => {
  process.env.WEMIND_HOME = home;
  fs.writeFileSync(
    path.join(home, "accounts.json"),
    JSON.stringify({
      default: "real",
      accounts: {
        real: {
          key: "real",
          botId: "b",
          userId: "u",
          baseUrl: "https://x",
          label: "main",
          addedAt: 1,
        },
      },
    }),
    "utf-8",
  );
  // 仓库的 vitest.setup.ts 把 WEMIND_AGENTS_DIR 指到空临时目录隔离真实 ~/.wemind/.agents；
  // 这里要测「定义已安装 → 四步全过」，所以显式把定义目录也指到本用例的 home。
  process.env.WEMIND_AGENTS_DIR = path.join(home, ".agents");
  fs.mkdirSync(path.join(home, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".agents", "fake.json"),
    JSON.stringify({ schemaVersion: 1, name: "fake", bin: "fake", args: [] }),
    "utf-8",
  );
  vi.resetModules();
  ({ cmdAgentVerify, checkWorkerLog } = await import("./cli-agent-verify.js"));
});

afterAll(() => {
  if (prevHome === undefined) delete process.env.WEMIND_HOME;
  else process.env.WEMIND_HOME = prevHome;
  delete process.env.WEMIND_AGENTS_DIR;
  delete process.env.WECHAT_DATA_DIR;
  process.exitCode = 0;
  fs.rmSync(home, { recursive: true, force: true });
});

const okCheck = async () => ({ ok: true, text: "ok" });
const OK_LOG = [
  "[worker-acp] spawn fake worker",
  "[worker-acp] initialized",
  "[worker-acp] session/new ok",
  "[worker-acp] prompt ok",
].join("\n");

function deps(extra: Record<string, unknown> = {}) {
  return {
    check: okCheck,
    dispatch: async () => "任务 #7 已派发（agent=fake）",
    endTask: async () => "已结束 #7",
    logSize: () => 0,
    logTail: () => OK_LOG,
    readState: () => ({
      tasks: [
        { id: 7, agent: "fake", startedAt: Date.now(), turns: 1, status: "done", lastOutput: "OK" },
      ],
    }),
    sleep: async () => {},
    ...extra,
  } as unknown as Parameters<typeof cmdAgentVerify>[1];
}

describe("checkWorkerLog（四行顺序）", () => {
  it("四行齐 → 绿", () => {
    expect(checkWorkerLog(OK_LOG, "fake")).toEqual({ ok: true, missing: [] });
  });

  it("缺 session/new ok → 红且点名缺哪行", () => {
    const text = OK_LOG.replace("session/new ok\n", "");
    const r = checkWorkerLog(text, "fake");
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["session/new ok"]);
  });

  it("prompt ok 排在 session/new ok 前面不算通过（只认顺序）", () => {
    const r = checkWorkerLog("initialized\nprompt ok", "fake");
    expect(r.ok).toBe(false);
    expect(r.missing).toContain("spawn fake worker");
  });

  it("四行各出现但顺序不对 → 红", () => {
    const text = [
      "[worker-acp] spawn fake worker",
      "[worker-acp] session/new ok",
      "[worker-acp] initialized",
      "[worker-acp] prompt ok",
    ].join("\n");
    const r = checkWorkerLog(text, "fake");
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual(["session/new ok"]);
  });
});

describe("cmdAgentVerify 编排", () => {
  it("没给目标 → 报用法", async () => {
    await expect(cmdAgentVerify([], deps())).rejects.toThrow(/需要 agent 名或定义文件/);
  });

  it("未知参数 → 报错，不静默忽略", async () => {
    await expect(cmdAgentVerify(["fake", "--nope"], deps())).rejects.toThrow(/未知参数/);
  });

  it("--wait / --timeout 非法值 → 立刻报错，不跑成「等了 NaNs」", async () => {
    for (const args of [
      ["fake", "--wait", "abc"],
      ["fake", "--wait", "0"],
      ["fake", "--wait", "-3"],
      ["fake", "--wait", "NaN"],
      ["fake", "--timeout", "abc"],
      ["fake", "--timeout", "0"],
    ]) {
      await expect(cmdAgentVerify(args, deps())).rejects.toThrow(/--(wait|timeout) 需要大于 0/);
    }
  });

  it("--wait 接受合法秒数，原样换算成毫秒", async () => {
    const text = await cmdAgentVerify(["fake", "--wait", "5"], deps());
    expect(text).toContain("✅ agent verify：fake（共 4 步，4 步通过）");
  });

  it("四步全过；默认不切换大脑", async () => {
    const text = await cmdAgentVerify(["fake"], deps());
    expect(text).toContain("✅ agent verify：fake（共 4 步，4 步通过）");
    expect(text).toContain("未切换");
  });

  it("握手失败 → 停在第 2 步，不派任务", async () => {
    let dispatched = false;
    const text = await cmdAgentVerify(
      ["fake"],
      deps({
        check: async (_t: string, o: { schemaOnly?: boolean }) =>
          o.schemaOnly ? { ok: true, text: "定义有效" } : { ok: false, text: "握手失败" },
        dispatch: async () => {
          dispatched = true;
          return "任务 #7";
        },
      }),
    );
    expect(text).toContain("❌ agent verify");
    expect(text).toContain("真机握手 ❌ 握手失败");
    expect(dispatched).toBe(false);
    process.exitCode = 0;
  });

  it("WECHAT_DATA_DIR 指向未登记目录 → 用它，且明说默认账号未改动", async () => {
    process.env.WECHAT_DATA_DIR = path.join(home, "sandbox");
    try {
      const text = await cmdAgentVerify(["fake"], deps());
      expect(text).toContain("账号：sandbox（来自 WECHAT_DATA_DIR，未登记在 accounts.json）");
      expect(text).toContain("默认账号：real（main），未改动");
    } finally {
      delete process.env.WECHAT_DATA_DIR;
    }
  });

  it("第 3 步派发失败 → 第 3 步红、退出码 1，第 4 步照跑", async () => {
    let logRead = false;
    const text = await cmdAgentVerify(
      ["fake"],
      deps({
        dispatch: async () => {
          throw new Error("daemon 没回复 #7");
        },
        logTail: () => {
          logRead = true;
          return OK_LOG;
        },
      }),
    );
    expect(text).toContain("任务通道 ❌ daemon 没回复 #7");
    expect(text).toContain("4/4 日志核对 ✅");
    expect(logRead).toBe(true); // 第 4 步照跑：派发失败时日志照样能帮人看清起没起进程
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("第 3 步派发的任务一直不回话 → 超时报红（用 --wait 秒数）", async () => {
    const text = await cmdAgentVerify(
      ["fake", "--wait", "0.001"],
      deps({
        readState: () => ({
          tasks: [{ id: 7, agent: "fake", startedAt: Date.now(), turns: 0, status: "running" }],
        }),
      }),
    );
    expect(text).toContain("任务通道 ❌ 等了 0s，任务 #7 还没回话");
    expect(text).not.toContain("NaN");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("第 4 步日志缺行 → 点名缺哪行", async () => {
    const text = await cmdAgentVerify(
      ["fake"],
      deps({ logTail: () => OK_LOG.replace("[worker-acp] prompt ok", "") }),
    );
    expect(text).toContain("日志核对 ❌ 缺少：prompt ok");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("--json：stdout 是纯 JSON，形状稳定且不含表格文字", async () => {
    const text = await cmdAgentVerify(["fake", "--json"], deps());
    const parsed = JSON.parse(text);
    expect(parsed).toEqual({
      schemaVersion: 1,
      ok: true,
      agent: "fake",
      key: "real",
      steps: [
        { id: 1, title: "定义有效", ok: true, detail: "ok" },
        { id: 2, title: "真机握手", ok: true, detail: "ok" },
        { id: 3, title: "任务通道", ok: true, detail: "任务 #7 首轮已回话：OK" },
        {
          id: 4,
          title: "日志核对",
          ok: true,
          detail: "spawn → initialized → session/new ok → prompt ok 全部出现",
        },
      ],
    });
    expect(text).not.toContain("未切换");
  });

  it("--switch 成功：第 5 步进 steps / --json，头改「全部完成」且 5 步全过", async () => {
    let switched: string[] = [];
    const json = await cmdAgentVerify(
      ["fake", "--switch", "--json"],
      deps({
        switchTo: async (n: string, k: string) => {
          switched = [n, k];
          return "✅ 已把 real 的大脑从 pi 换成 fake\n账号：real（main）";
        },
      }),
    );
    const parsed = JSON.parse(json);
    expect(switched).toEqual(["fake", "real"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.steps).toHaveLength(5);
    expect(parsed.steps[4]).toEqual({
      id: 5,
      title: "切换大脑",
      ok: true,
      detail: "✅ 已把 real 的大脑从 pi 换成 fake",
    });

    const text = await cmdAgentVerify(
      ["fake", "--switch"],
      deps({ switchTo: async () => "✅ 已切换" }),
    );
    expect(text).toContain("✅ agent verify：fake（共 5 步，5 步通过）");
    expect(text).toContain("5/5 切换大脑 ✅ ✅ 已切换");
    expect(text).toContain("全部完成");
    expect(text).not.toContain("四步全过");
    process.exitCode = 0;
  });

  it("--switch 失败：第 5 步红、退出码 1、头是失败且不提示「已接上」", async () => {
    const text = await cmdAgentVerify(
      ["fake", "--switch"],
      deps({
        switchTo: async () => {
          throw new Error("daemon 未在运行");
        },
      }),
    );
    expect(text).toContain("❌ agent verify：fake（共 5 步，4 步通过）");
    expect(text).toContain("5/5 切换大脑 ❌ daemon 未在运行");
    expect(text).not.toContain("四步全过");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("子命令污染 exitCode（派发失败时置 1）→ 整体全过时按结果还原为 0", async () => {
    process.exitCode = 0;
    const text = await cmdAgentVerify(
      ["fake"],
      deps({
        dispatch: async () => {
          process.exitCode = 1; // cmdTask 的 ack 失败会这么干
          return "任务 #7 已派发（agent=fake）";
        },
      }),
    );
    expect(text).toContain("✅ agent verify：fake（共 4 步，4 步通过）");
    expect(process.exitCode).toBe(0);
  });
});
