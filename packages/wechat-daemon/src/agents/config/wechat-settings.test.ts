import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { ensureParityAccountDirs } from "./account-bootstrap.js";
import {
  DEFAULT_MEMORY_SETTINGS,
  defaultWechatSettings,
  ensureWechatSettings,
  normalizeDelegation,
  normalizeHistory,
  normalizeReplyStyle,
  readWechatSettings,
  replyStyleHint,
  saveWechatSettings,
  wechatSettingsPath,
} from "./wechat-settings.js";

const tmpDirs: string[] = [];

/** 用例目录统一登记，文件结束时一起删掉：否则每跑一次全量测试就在真机 TEMP 里多留几个。 */
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-wxsettings-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("normalizeReplyStyle", () => {
  it("认 concise（大小写与空白不敏感）", () => {
    expect(normalizeReplyStyle("concise")).toBe("concise");
    expect(normalizeReplyStyle("  CONCISE ")).toBe("concise");
  });

  it("null / 空串 / off / none / default 都表示关闭", () => {
    for (const v of [null, undefined, "", "off", "OFF", "none", "default"])
      expect(normalizeReplyStyle(v)).toBeNull();
  });

  it("无法识别的值返回 undefined（不静默归到某一档）", () => {
    expect(normalizeReplyStyle("tldr")).toBeUndefined();
    expect(normalizeReplyStyle(1)).toBeUndefined();
    expect(normalizeReplyStyle({ preset: "concise" })).toBeUndefined();
  });
});

describe("normalizeDelegation", () => {
  it("认 auto/off，缺省与旧值按 auto", () => {
    expect(normalizeDelegation("auto")).toBe("auto");
    expect(normalizeDelegation("off")).toBe("off");
    expect(normalizeDelegation(null)).toBe("auto");
    expect(normalizeDelegation(undefined)).toBe("auto");
    expect(normalizeDelegation("on")).toBe("auto");
    expect(normalizeDelegation("manual")).toBe("off");
  });

  it("无法识别的值返回 undefined", () => {
    expect(normalizeDelegation("maybe")).toBeUndefined();
    expect(normalizeDelegation(1)).toBeUndefined();
  });
});

describe("readWechatSettings", () => {
  it("缺文件回落默认（不注入），不报错", () => {
    const dir = tmp();
    expect(readWechatSettings(dir)).toEqual({
      settings: defaultWechatSettings(),
    });
  });

  it("坏 JSON / 非对象：回落到默认并带 problem", () => {
    const dir = tmp();
    fs.writeFileSync(wechatSettingsPath(dir), "{ not json");
    expect(readWechatSettings(dir).settings).toEqual(defaultWechatSettings());
    expect(readWechatSettings(dir).problem).toContain("JSON");

    fs.writeFileSync(wechatSettingsPath(dir), "[1,2,3]");
    expect(readWechatSettings(dir).settings).toEqual(defaultWechatSettings());
    expect(readWechatSettings(dir).problem).toContain("不是对象");
  });

  it("replyStyle 取值无效：回落默认并给出可读告警", () => {
    const dir = tmp();
    fs.writeFileSync(wechatSettingsPath(dir), JSON.stringify({ version: 1, replyStyle: "tldr" }));
    const r = readWechatSettings(dir);
    expect(r.settings.replyStyle).toBeNull();
    expect(r.problem).toContain("replyStyle");
  });

  it("memory.agent 与 weeklyNotify 按规则规范化", () => {
    const dir = tmp();
    fs.writeFileSync(
      wechatSettingsPath(dir),
      JSON.stringify({ memory: { agent: "  worker  ", weeklyNotify: false } }),
    );
    const r = readWechatSettings(dir);
    expect(r.settings.memory.agent).toBe("worker");
    expect(r.settings.memory.weeklyNotify).toBe(false);

    fs.writeFileSync(wechatSettingsPath(dir), JSON.stringify({ memory: { agent: {} } }));
    const bad = readWechatSettings(dir);
    expect(bad.settings.memory.agent).toBeNull();
    expect(bad.problem).toContain("memory.agent");
  });

  it("兼容读取旧字段 memory.retentionDays，但输出改用 archivedRetentionDays", () => {
    const dir = tmp();
    fs.writeFileSync(wechatSettingsPath(dir), JSON.stringify({ memory: { retentionDays: 30 } }));
    const got = readWechatSettings(dir);
    expect(got.problem).toBeUndefined();
    expect(got.settings.memory.archivedRetentionDays).toBe(30);
    expect(got.settings.memory).not.toHaveProperty("retentionDays");
  });

  it("读到 concise 时原样返回，不因缺 version 字段失败", () => {
    const dir = tmp();
    fs.writeFileSync(wechatSettingsPath(dir), JSON.stringify({ replyStyle: "concise" }));
    expect(readWechatSettings(dir).settings).toEqual({
      version: 1,
      replyStyle: "concise",
      delegation: "auto",
      history: { enabled: true, days: 7, maxBytes: 250 * 1024 * 1024 },
      memory: {
        enabled: true,
        dailyEnabled: true,
        dailyTime: "03:00",
        weeklyEnabled: true,
        weeklyDay: 0,
        weeklyTime: "04:00",
        archivedRetentionDays: 0,
        agent: null,
        weeklyNotify: true,
      },
    });
  });
});

describe("账户骨架与写入", () => {
  it("新账号骨架创建空设置文件，且不覆盖已存在的用户选择", () => {
    const dir = tmp();
    ensureParityAccountDirs(dir);
    expect(JSON.parse(fs.readFileSync(wechatSettingsPath(dir), "utf-8"))).toEqual({
      version: 1,
      replyStyle: null,
      delegation: "auto",
      history: { enabled: true, days: 7, maxBytes: 250 * 1024 * 1024 },
      memory: DEFAULT_MEMORY_SETTINGS,
    });

    saveWechatSettings(
      {
        version: 1,
        replyStyle: "concise",
        delegation: "auto",
        history: { enabled: true, days: 7, maxBytes: 250 * 1024 * 1024 },
        memory: DEFAULT_MEMORY_SETTINGS,
      },
      dir,
    );
    ensureWechatSettings(dir);
    ensureParityAccountDirs(dir);
    expect(readWechatSettings(dir).settings.replyStyle).toBe("concise");
  });

  it("save 后可原样读回 off", () => {
    const dir = tmp();
    saveWechatSettings(
      {
        version: 1,
        replyStyle: "concise",
        delegation: "auto",
        history: { enabled: true, days: 7, maxBytes: 250 * 1024 * 1024 },
        memory: DEFAULT_MEMORY_SETTINGS,
      },
      dir,
    );
    saveWechatSettings(
      {
        version: 1,
        replyStyle: null,
        delegation: "auto",
        history: { enabled: true, days: 7, maxBytes: 250 * 1024 * 1024 },
        memory: DEFAULT_MEMORY_SETTINGS,
      },
      dir,
    );
    expect(readWechatSettings(dir).settings.replyStyle).toBeNull();
  });
});

describe("replyStyleHint", () => {
  it("关闭时返回空串（拼 prompt 时不产生多余段落）", () => {
    expect(replyStyleHint(null)).toBe("");
  });

  it("concise 时返回非空提示，且提到精简", () => {
    const hint = replyStyleHint("concise");
    expect(hint.length).toBeGreaterThan(0);
    expect(hint).toContain("精简");
  });
});

describe("坏文件与非法 enabled", () => {
  it("settings 不是合法 JSON 时拒绝覆盖，原文件保持原样", () => {
    const dir = tmp();
    const file = wechatSettingsPath(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ 坏掉的 json", "utf-8");
    expect(() =>
      saveWechatSettings(
        {
          version: 1,
          replyStyle: "concise",
          delegation: "auto",
          history: { enabled: true, days: 7, maxBytes: 1 },
          memory: DEFAULT_MEMORY_SETTINGS,
        },
        dir,
      ),
    ).toThrow(/不是合法 JSON/);
    expect(fs.readFileSync(file, "utf-8")).toBe("{ 坏掉的 json");
  });

  it("history.enabled 非布尔时按「开启」处理，而不是静默关掉", () => {
    const r = normalizeHistory({ enabled: "no", days: 7 });
    expect(r.value.enabled).toBe(true);
    expect(r.problem).toContain("按开启处理");
  });
});
