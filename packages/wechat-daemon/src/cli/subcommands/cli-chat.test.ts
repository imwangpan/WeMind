import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2024, 4, 1, 3, 0, 0);
let dataDir = "";
let dbPath = "";

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return {
    ...actual,
    get DATA_DIR() {
      return dataDir;
    },
  };
});

const { HistoryStore } = await import("../../history/store.js");
const { segmentText } = await import("../../history/segment.js");
const { cmdChat } = await import("./cli-chat.js");

function seed(dir: string): void {
  const store = new HistoryStore(path.join(dir, "chat-history", "chat.db"), NOW);
  store.upsertSession({
    sessionId: "sess-a",
    label: "报错排查",
    userId: "u1",
    agent: "brain",
    createdAt: NOW - 60_000,
    lastUsedAt: NOW,
  });
  const turn = store.insertTurn({
    sessionId: "sess-a",
    userId: "u1",
    kind: "brain",
    agent: "brain",
    model: "m1",
    status: "running",
    inputText: "今天报错了吗",
    startedAt: NOW - 60_000,
  });
  store.insertEvents(turn, [
    {
      seq: 1,
      at: NOW - 60_000,
      type: "tool",
      toolId: "logs",
      text: "查日志",
      detail: "brain grep",
    },
    { seq: 2, at: NOW - 59_000, type: "out", text: "报了三次" },
  ]);
  store.finalizeTurn(turn, {
    status: "ok",
    endedAt: NOW,
    sentText: "报了三次",
    answerChars: 4,
    usageUsed: 10,
    usageSize: 100,
  });
  // 入库文本要按字切（segmentText），查询侧才会拼出同样的 token 序列。
  store.insertSearchRow(turn, "sess-a", segmentText("今天报错了吗 报了三次 查日志"));
  store.close();
}

function shortId(): number {
  const store = new HistoryStore(dbPath, NOW);
  try {
    return store.query<{ short_id: number }>("SELECT short_id FROM chat_sessions")[0].short_id;
  } finally {
    store.close();
  }
}

let savedDataDir: string | undefined;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-chat-cli-"));
  dbPath = path.join(dataDir, "chat-history", "chat.db");
  // chat 命令按 WECHAT_DATA_DIR 定位账号目录；测试里必须指到临时目录，不能读机器的真实账号。
  savedDataDir = process.env.WECHAT_DATA_DIR;
  process.env.WECHAT_DATA_DIR = dataDir;
});

afterEach(() => {
  if (savedDataDir === undefined) delete process.env.WECHAT_DATA_DIR;
  else process.env.WECHAT_DATA_DIR = savedDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("wemind chat", () => {
  it("给用法", () => {
    expect(cmdChat([])).toContain("chat list");
    expect(cmdChat(["help"])).toContain("chat export");
  });

  it("没记过任何东西时不建库，并直说没有记录", () => {
    expect(() => cmdChat(["list"])).toThrow("还没有聊天记录");
    expect(fs.existsSync(dbPath)).toBe(false);
  });

  it("list/show/turn 串起来看得懂", () => {
    seed(dataDir);
    const list = cmdChat(["list"]);
    expect(list).toContain("报错排查");
    expect(list).toContain(`#${shortId()}`);
    expect(list).toContain("1 轮");

    const show = cmdChat(["show", String(shortId())]);
    expect(show).toContain("今天报错了吗");
    expect(show).toContain("报了三次");

    const turnId = show.match(/^#(\d+)/m)?.[1];
    expect(turnId).toBeTruthy();
    const detail = cmdChat(["turn", turnId!]);
    expect(detail).toContain("【输入】");
    expect(detail).toContain("【过程】");
    expect(detail).toContain("tool logs: 查日志 — brain grep");
    expect(detail).toContain("【输出】");
    expect(detail).toContain("用量：10/100");
  });

  it("找不到的会话/回合给出明确报错", () => {
    seed(dataDir);
    expect(() => cmdChat(["show", "9999"])).toThrow("没有编号为 9999 的会话");
    expect(() => cmdChat(["turn", "9999"])).toThrow("没有 9999 号回合");
  });

  it("search 命中与落空", () => {
    seed(dataDir);
    expect(cmdChat(["search", "今天报错了吗 报了三次 查日志"])).toContain("搜到 1 条（短语匹配）");
    expect(cmdChat(["search", "完全不相干的词"])).toContain("没有命中");
  });

  it("stats 报体积、回合数与保留策略", () => {
    seed(dataDir);
    const out = cmdChat(["stats"]);
    expect(out).toContain("回合 1");
    expect(out).toContain("保留策略：记录已开启");
    expect(out).toContain("保留 7 天");
  });

  it("export 写出文件，能选格式与目标目录", () => {
    seed(dataDir);
    const dir = path.join(dataDir, "out");
    const msg = cmdChat(["export", "--format", "csv", "--out", dir]);
    expect(msg).toContain("已导出 1 轮");
    const file = fs.readdirSync(dir).find((f) => f.endsWith(".csv"));
    expect(file).toBeTruthy();
    expect(fs.readFileSync(path.join(dir, file!), "utf-8")).toContain("今天报错了吗");
  });

  it("clear 不给 --yes 不动库；--days 0 才全删", () => {
    seed(dataDir);
    expect(() => cmdChat(["clear", "--days", "0"])).toThrow("--yes");
    expect(cmdChat(["clear", "--days", "0", "--yes"])).toContain("已删除全部 1 轮");
    expect(cmdChat(["stats"])).toContain("回合 0");
  });

  it("config 不给参数报当前档位；给了就写进 wechat-settings.json", () => {
    seed(dataDir);
    expect(cmdChat(["config"])).toContain("保留 7 天");
    const msg = cmdChat(["config", "days", "14", "max-mb", "500"]);
    expect(msg).toContain("days=14");
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "wechat-settings.json"), "utf-8"));
    expect(saved.history).toMatchObject({ days: 14, maxBytes: 500 * 1024 * 1024, enabled: true });
    expect(cmdChat(["stats"])).toContain("保留 14 天");
    expect(cmdChat(["config", "off"])).toContain("enable=false");
    expect(cmdChat(["config", "max-mb", "0"])).toContain("max-mb=0");
    expect(() => cmdChat(["config", "days", "5"])).toThrow("days 只能是");
  });
});
