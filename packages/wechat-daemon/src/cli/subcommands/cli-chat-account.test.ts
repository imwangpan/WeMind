import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2024, 4, 1, 3, 0, 0);
let root = "";
const accountDirs: Record<string, string> = {};

vi.mock("@wemind/wechat-ilink-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wemind/wechat-ilink-core")>();
  return {
    ...actual,
    // 账号目录跟着 accounts.json 走：测试里用 key → 临时子目录代替。
    accountDir: (key: string) => accountDirs[key] ?? path.join(root, `missing-${key}`),
  };
});

// `pickKey(sel)` 就是「显式 key/label 优先，否则默认账号」，这里替身成同样的语义。
vi.mock("../cli-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cli-context.js")>();
  return { ...actual, pickKey: (sel?: string) => sel ?? "main" };
});

const { HistoryStore } = await import("../../history/store.js");
const { cmdChat } = await import("./cli-chat.js");

function seed(dir: string, sessionId: string): void {
  const store = new HistoryStore(path.join(dir, "chat-history", "chat.db"), NOW);
  store.upsertSession({
    sessionId,
    userId: "u1",
    agent: "brain",
    createdAt: NOW - 60_000,
    lastUsedAt: NOW,
  });
  const turn = store.insertTurn({
    sessionId,
    userId: "u1",
    kind: "brain",
    agent: "brain",
    status: "running",
    inputText: "你好",
    startedAt: NOW - 60_000,
  });
  store.finalizeTurn(turn, { status: "ok", endedAt: NOW, sentText: "好", answerChars: 1 });
  store.close();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-chat-acct-"));
  accountDirs.main = path.join(root, "main");
  accountDirs.alt = path.join(root, "alt");
  delete process.env.WECHAT_DATA_DIR;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("wemind chat 按账号找目录", () => {
  it("不带 --key 走默认账号，带了就查指定账号", () => {
    seed(accountDirs.main, "sess-main");
    seed(accountDirs.alt, "sess-alt");

    expect(cmdChat(["stats"])).toContain(
      `记录库：${path.join(accountDirs.main, "chat-history", "chat.db")}`,
    );
    expect(cmdChat(["stats", "--key", "alt"])).toContain(
      `记录库：${path.join(accountDirs.alt, "chat-history", "chat.db")}`,
    );
    expect(cmdChat(["list"])).toContain("sess-main");
    expect(cmdChat(["list", "--key", "alt"])).toContain("sess-alt");
  });

  it("指定了没登记过的账号就说没有记录，不会退回去读默认账号", () => {
    seed(accountDirs.main, "sess-main");
    expect(() => cmdChat(["stats", "--key", "nope"])).toThrow(/还没有聊天记录/);
  });

  it("WECHAT_DATA_DIR 是账号目录的注入来源，优先于默认账号", () => {
    seed(accountDirs.main, "sess-main");
    seed(accountDirs.alt, "sess-alt");
    process.env.WECHAT_DATA_DIR = accountDirs.alt;
    try {
      expect(cmdChat(["list"])).toContain("sess-alt");
    } finally {
      delete process.env.WECHAT_DATA_DIR;
    }
  });
});
