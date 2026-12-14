import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HistoryStore, historyDbPath } from "../../history/store.js";
import { routeApi, type ApiContext } from "../routes.js";
import {
  exportChat,
  getChatStats,
  getChatTurn,
  listChatSessions,
  listChatTurns,
  searchChat,
} from "./chat.js";

const dirs: string[] = [];
const NOW = 1_700_000_000_000;

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-chat-api-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0))
    fs.rmSync(d, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
});

function seed(dir: string): void {
  const s = new HistoryStore(historyDbPath(dir), NOW);
  s.upsertSession({
    sessionId: "sess-a",
    userId: "owner",
    agent: "brain",
    label: "报错排查",
    createdAt: NOW,
    lastUsedAt: NOW,
  });
  const id = s.insertTurn({
    sessionId: "sess-a",
    userId: "owner",
    kind: "brain",
    agent: "brain",
    status: "ok",
    inputText: "今天报错了吗",
    startedAt: NOW,
  });
  s.insertEvents(id, [
    {
      seq: 1,
      at: NOW + 10,
      type: "tool",
      toolId: "t1",
      text: "查日志",
      detail: "brain grep 报错",
    },
    { seq: 2, at: NOW + 20, type: "answer", text: "报了三次" },
  ]);
  s.finalizeTurn(id, {
    status: "ok",
    sentText: "报了三次",
    endedAt: NOW + 30,
    durationMs: 30,
  });
  s.insertSearchRow(id, "sess-a", "今天报错了吗 报了三次 查日志");
  s.close();
}

const ctx = (dataDir: string): ApiContext => ({
  dataDir,
  accountKey: "k",
  owner: "owner",
  version: "0.9.1",
});

describe("chat 服务：没记录时不建库", () => {
  it("空目录下所有接口都返回空结果", () => {
    const dir = tempDir();
    expect(listChatSessions(dir)).toEqual({
      items: [],
      nextCursor: undefined,
      total: 0,
    });
    expect(getChatStats(dir).turns).toBe(0);
    expect(exportChat(dir, { format: "md" }).body).toContain("没有记录");
    expect(() => listChatTurns(dir, { sessionId: "x" })).toThrow(/没有这个会话/);
    expect(fs.existsSync(historyDbPath(dir))).toBe(false);
  });
});

describe("chat 服务：有记录时", () => {
  it("会话、回合、详情、搜索、统计都读得到", () => {
    const dir = tempDir();
    seed(dir);

    const sessions = listChatSessions(dir, { userId: "owner" });
    expect(sessions.items[0].sessionId).toBe("sess-a");
    expect(sessions.items[0].label).toBe("报错排查");
    expect(sessions.total).toBe(1);

    const turns = listChatTurns(dir, {
      userId: "owner",
      shortId: sessions.items[0].shortId,
    });
    expect(turns.items).toHaveLength(1);
    expect(turns.items[0].inputText).toBe("今天报错了吗");

    const detail = getChatTurn(dir, turns.items[0].id);
    expect(detail.events.map((e) => e.type)).toEqual(["tool", "answer"]);

    const found = searchChat(dir, {
      q: "报错",
      userId: "owner",
      now: NOW + 100,
    });
    expect(found.hits.length).toBe(1);
    expect(() => searchChat(dir, { q: "  " })).toThrow(/q 不能为空/);

    expect(getChatStats(dir, { userId: "owner" }).events).toBe(2);
  });

  it("导出三种格式都能拿到内容和文件名", () => {
    const dir = tempDir();
    seed(dir);
    const md = exportChat(dir, { format: "md", userId: "owner" });
    expect(md.contentType).toContain("text/markdown");
    expect(md.body).toContain("报了三次");
    expect(md.filename.endsWith(".md")).toBe(true);

    const csv = exportChat(dir, { format: "csv", userId: "owner" });
    expect(csv.contentType).toContain("text/csv");
    expect(csv.body.split("\n")[0]).toContain("回合");
    expect(csv.body).toContain("今天报错了吗");

    const jsonl = exportChat(dir, { format: "jsonl", userId: "owner" });
    expect(jsonl.body.trim().split("\n")[0]).toContain('"turn"');
  });

  it("找不到的回合/会话给 404，坏 format 给 400", () => {
    const dir = tempDir();
    seed(dir);
    expect(() => getChatTurn(dir, 9999)).toThrow(/没有 9999 号回合/);
    expect(() => listChatTurns(dir, { sessionId: "nope" })).toThrow(/没有这个会话/);
    expect(() => exportChat(dir, { format: "xml" as never })).toThrow(/format 只能是/);
  });
});

describe("chat 路由", () => {
  const req = (dataDir: string, pathname: string, query = ""): ReturnType<typeof routeApi> =>
    routeApi(ctx(dataDir), {
      method: "GET",
      pathname,
      query: new URLSearchParams(query),
      body: undefined,
    });

  it("六个 /chat/* 都挂上了，非法游标报 400", () => {
    const dir = tempDir();
    seed(dir);
    expect(req(dir, "/api/v1/chat/sessions").status).toBe(200);
    expect(req(dir, "/api/v1/chat/turns", "sessionId=sess-a").status).toBe(200);
    expect(req(dir, "/api/v1/chat/turns/1").status).toBe(200);
    expect(req(dir, "/api/v1/chat/search", "q=报错").status).toBe(200);
    expect(req(dir, "/api/v1/chat/stats").status).toBe(200);
    expect(() => req(dir, "/api/v1/chat/sessions", "cursor=abc")).toThrow(/lastUsedAt:shortId/);
    expect(() => req(dir, "/api/v1/chat/export", "format=xml")).toThrow(/format 只能是/);
  });

  it("export 走 raw 通道，带附件文件名", () => {
    const dir = tempDir();
    seed(dir);
    const res = req(dir, "/api/v1/chat/export", "format=md");
    expect("raw" in res).toBe(true);
    if ("raw" in res) {
      expect(res.raw.contentType).toContain("text/markdown");
      expect(res.raw.filename?.endsWith(".md")).toBe(true);
    }
  });
});
