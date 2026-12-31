import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findLatestLocalSession, registerPiAcpSessionMap } from "./local-session.js";

let tmp = "";

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-local-session-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writePiSession(root: string, cwd: string, id: string, mtimeSec: number): string {
  const dir = path.join(root, "project");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-12-30_${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", id, cwd })}\n{"type":"message"}\n`);
  fs.utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

describe("findLatestLocalSession", () => {
  it("pi 按 cwd 匹配并取最近写入的会话", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    const sessions = path.join(home, ".pi", "agent", "sessions");
    fs.mkdirSync(cwd, { recursive: true });
    writePiSession(sessions, cwd, "old-session", 1000);
    writePiSession(sessions, cwd, "new-session", 2000);
    writePiSession(sessions, path.join(tmp, "other"), "other-session", 3000);
    expect(findLatestLocalSession("pi", cwd, { home, env: {} })?.sessionId).toBe("new-session");
  });

  it("claude-code 按项目 slug 目录取最新 jsonl", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const slug = path.resolve(cwd).replace(/[:\\/]/g, "-");
    const dir = path.join(home, ".claude", "projects", slug);
    fs.mkdirSync(dir, { recursive: true });
    const older = path.join(dir, "sid-old.jsonl");
    const newer = path.join(dir, "sid-new.jsonl");
    fs.writeFileSync(older, "{}\n");
    fs.writeFileSync(newer, "{}\n");
    fs.utimesSync(older, 1000, 1000);
    fs.utimesSync(newer, 2000, 2000);
    expect(findLatestLocalSession("claude-code", cwd, { home, env: {} })?.sessionId).toBe(
      "sid-new",
    );
  });

  it("codex 读 session_meta 的 cwd 并取最新会话", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(home, ".codex", "sessions", "2026", "12", "30");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      "rollout-2026-12-30T10-00-00-11111111-2222-3333-4444-555555555555.jsonl",
    );
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session_meta", payload: { id: "codex-session", cwd } })}\n`,
    );
    expect(findLatestLocalSession("codex", cwd, { home, env: {} })?.sessionId).toBe(
      "codex-session",
    );
  });

  it("opencode 从 session_v2 按目录取最近会话", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(dir, { recursive: true });
    const dbPath = path.join(dir, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE session_v2 (id TEXT, directory TEXT, time_updated INTEGER)");
    const stmt = db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)");
    stmt.run("ses-old", cwd, 100);
    stmt.run("ses-new", cwd, 200);
    stmt.run("ses-other", path.join(tmp, "other"), 300);
    db.close();
    expect(findLatestLocalSession("opencode", cwd, { home, env: {} })?.sessionId).toBe("ses-new");
  });

  it("registerPiAcpSessionMap 预登记本地 pi 会话并保留已有映射", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    const sessions = path.join(home, ".pi", "agent", "sessions");
    fs.mkdirSync(cwd, { recursive: true });
    const file = writePiSession(sessions, cwd, "pi-local-1", 2000);
    const mapFile = path.join(home, ".pi", "pi-acp", "session-map.json");
    fs.mkdirSync(path.dirname(mapFile), { recursive: true });
    fs.writeFileSync(
      mapFile,
      JSON.stringify({
        version: 1,
        sessions: { old: { sessionId: "old", cwd, sessionFile: "old.jsonl" } },
      }),
    );
    const reg = registerPiAcpSessionMap("pi-local-1", { home, env: {} });
    expect(reg).toMatchObject({ sessionId: "pi-local-1", sessionFile: file, cwd });
    const saved = JSON.parse(fs.readFileSync(mapFile, "utf8")) as {
      version: number;
      sessions: Record<string, { sessionFile: string; cwd: string }>;
    };
    expect(saved.version).toBe(1);
    expect(saved.sessions.old).toBeDefined();
    expect(saved.sessions["pi-local-1"]).toMatchObject({ sessionFile: file, cwd });
    expect(registerPiAcpSessionMap("missing", { home, env: {} })).toBeNull();
  });

  it("找不到或 agent 不支持时返回 null", () => {
    const home = path.join(tmp, "home");
    const cwd = path.join(tmp, "project");
    fs.mkdirSync(cwd, { recursive: true });
    expect(findLatestLocalSession("pi", cwd, { home, env: {} })).toBeNull();
    expect(findLatestLocalSession("unknown-agent", cwd, { home, env: {} })).toBeNull();
  });
});
