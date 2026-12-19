import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { HistoryStore, HISTORY_SCHEMA_VERSION, historyDbPath } from "./store.js";

const dirs: string[] = [];
const stores: HistoryStore[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-history-v3-"));
  dirs.push(d);
  return d;
}

function open(dir: string, now = 1_700_000_000_000): HistoryStore {
  const s = new HistoryStore(historyDbPath(dir), now);
  stores.push(s);
  return s;
}

function makeV2(dir: string): string {
  const dbPath = historyDbPath(dir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE chat_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      quote TEXT
    );
    CREATE TABLE chat_message_refs (
      message_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      turn_id INTEGER NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
      user_id TEXT,
      body TEXT,
      media TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, direction, turn_id)
    );
    INSERT INTO chat_turns(id, user_id, quote) VALUES (1, 'u1', '{"svr_id":"svr-1"}');
    INSERT INTO chat_turns(id, user_id, quote) VALUES (2, 'u2', '{"svr_id":"svr-2"}');
    INSERT INTO chat_turns(id, user_id, quote) VALUES (3, 'u1', '{"svr_id":"svr-3"}');
    INSERT INTO chat_message_refs VALUES ('m1', 'in', 1, NULL, '旧正文', NULL, 10);
    INSERT INTO chat_message_refs VALUES ('m1', 'in', 3, NULL, '最新正文', '{"kind":"image"}', 20);
    INSERT INTO chat_message_refs VALUES ('m2', 'out', 2, NULL, '出站', '{"kind":"file"}', 8);
  `);
  db.close();
  return dbPath;
}

function makeV1(dir: string): string {
  const dbPath = historyDbPath(dir);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE chat_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      quote TEXT
    );
    INSERT INTO chat_turns(id, user_id, quote) VALUES (1, 'u1', '{"svr_id":"svr-1"}');
  `);
  db.close();
  return dbPath;
}

afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("chat_message_refs v2 → v3 迁移", () => {
  it("去重取最新、补齐 user_id/quote、可空 turn_id、保留备份", () => {
    const dir = tmp();
    const dbPath = makeV2(dir);
    const s = open(dir);
    expect(s.problem).toBeUndefined();
    expect(s.query<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(
      HISTORY_SCHEMA_VERSION,
    );
    expect(fs.existsSync(`${dbPath}.v2.1700000000000.bak`)).toBe(true);

    const row = s.query<any>("SELECT * FROM chat_message_refs WHERE message_id = 'm1'")[0];
    expect(row).toMatchObject({
      direction: "in",
      turn_id: 3,
      user_id: "u1",
      body: "最新正文",
      media: '{"kind":"image"}',
    });
    expect(JSON.parse(row.quote)).toEqual({ svr_id: "svr-3" });
    const out = s.query<any>("SELECT * FROM chat_message_refs WHERE message_id = 'm2'")[0];
    expect(out).toMatchObject({ user_id: "u2", direction: "out", body: "出站" });
    expect(out.quote).toBeNull();
    expect(s.query<{ n: number }>("SELECT COUNT(*) AS n FROM chat_message_refs")[0]?.n).toBe(2);
  });

  it("删除回合后引用索引保留，turn_id 置 NULL；出站 ref 可脱离回合登记", () => {
    const dir = tmp();
    makeV2(dir);
    const s = open(dir);
    s.query("DELETE FROM chat_turns WHERE id = 3");
    const row = s.query<any>("SELECT turn_id FROM chat_message_refs WHERE message_id = 'm1'")[0];
    expect(row.turn_id).toBeNull();

    s.addMessageRef(null, {
      messageId: "notice-1",
      direction: "out",
      userId: "u1",
      body: "通知",
      createdAt: 99,
    });
    expect(s.findMessageById("notice-1", "u1")).toMatchObject({
      turnId: null,
      direction: "out",
      body: "通知",
    });
    expect(s.findMessageById("notice-1", "u2")).toBeUndefined();
  });

  it("同 message_id+direction 再次登记不是重复行，而是更新字段", () => {
    const dir = tmp();
    makeV2(dir);
    const s = open(dir);
    s.addMessageRef(1, {
      messageId: "m1",
      direction: "in",
      userId: "u1",
      body: "新正文",
      media: { kind: "image", name: "a.png" },
      quote: { svr_id: "svr-2" },
      createdAt: 20,
    });
    expect(s.query<{ n: number }>("SELECT COUNT(*) AS n FROM chat_message_refs")[0]?.n).toBe(2);
    const ref = s.findMessageById("m1", "u1");
    expect(ref).toMatchObject({ body: "新正文", media: { kind: "image", name: "a.png" } });
    expect(ref?.quote).toEqual({ svr_id: "svr-2" });
  });
});

describe("chat_message_refs v1 → v3 迁移", () => {
  it("v1 库也能直接升到 v3 并新建引用表", () => {
    const dir = tmp();
    makeV1(dir);
    const s = open(dir);
    expect(s.problem).toBeUndefined();
    expect(s.query<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(3);
    expect(
      s.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='chat_message_refs'",
      ),
    ).toHaveLength(1);
    expect(s.query<{ name: string }>("PRAGMA table_info(chat_turns)").map((r) => r.name)).toEqual(
      expect.arrayContaining(["message_id", "inbound_msgs"]),
    );
  });
});
