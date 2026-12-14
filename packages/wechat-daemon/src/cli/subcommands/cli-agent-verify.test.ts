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
});

describe("cmdAgentVerify 编排", () => {
  it("没给目标 → 报用法", async () => {
    await expect(cmdAgentVerify([], deps())).rejects.toThrow(/需要 agent 名或定义文件/);
  });

  it("未知参数 → 报错，不静默忽略", async () => {
    await expect(cmdAgentVerify(["fake", "--nope"], deps())).rejects.toThrow(/未知参数/);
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
});
