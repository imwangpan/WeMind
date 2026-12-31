import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { writeJsonAtomic } from "../shared/io/atomic-json.js";

/**
 * 本地 Agent 会话定位：`wemind_task_handoff` 省略 session_id 时，按 agent + cwd 找到最近写入的会话。
 * 只读各 Agent 自己的会话首行/数据库元数据，不读取消息内容；找不到就返回 null，由调用方提示显式传 session_id。
 */
export type LocalSessionMatch = {
  sessionId: string;
  /** 命中的会话文件或数据库路径，仅用于日志/排错。 */
  source: string;
  modifiedAt: number;
};

export type LocalSessionLookupOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** pi 会话头没有 cwd 时的兜底（一般用不到）。 */
  cwd?: string;
};

/** 与 task-runtime 的 SAFE_SESSION_ID 保持一致：会话 ID 会被拼进本地恢复命令。 */
const SAFE_SESSION_ID = /^[A-Za-z0-9_][A-Za-z0-9._:@/+=-]{0,511}$/;

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameCwd(a: unknown, b: string): boolean {
  if (typeof a !== "string" || !a.trim()) return false;
  return normalizeCwd(a) === normalizeCwd(b);
}

function safeId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_SESSION_ID.test(trimmed) ? trimmed : null;
}

/** 只读文件第一行；会话首行通常只有几百字节。 */
function readFirstLine(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(16 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString("utf8", 0, n).split(/\r?\n/, 1)[0] ?? null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败不影响查找结果。
      }
    }
  }
}

function parseJsonLine(line: string | null): Record<string, unknown> | null {
  if (!line) return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 列出目录下（递归）的 .jsonl 文件，按 mtime 从新到旧，限制数量避免扫描整盘。 */
function listJsonlFiles(dir: string, maxFiles = 500): string[] {
  const files: Array<{ file: string; mtime: number }> = [];
  const visit = (current: string, depth: number): void => {
    if (depth > 6 || files.length >= maxFiles * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          files.push({ file: full, mtime: st.mtimeMs });
        } catch {
          // 文件可能正被 Agent 替换；跳过即可。
        }
      }
    }
  };
  visit(dir, 0);
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, maxFiles).map((f) => f.file);
}

function fileMtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function findInPi(cwd: string, home: string, env: NodeJS.ProcessEnv): LocalSessionMatch | null {
  const base =
    env.PI_CODING_AGENT_SESSION_DIR?.trim() ||
    path.join(env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent"), "sessions");
  for (const file of listJsonlFiles(base)) {
    const head = parseJsonLine(readFirstLine(file));
    if (!head || head.type !== "session") continue;
    if (!sameCwd(head.cwd, cwd)) continue;
    const id = safeId(head.id);
    if (id) return { sessionId: id, source: file, modifiedAt: fileMtime(file) };
  }
  return null;
}

/** Claude Code 的项目目录名：把路径里的 `:`、`/`、`\\` 都替换成 `-`。 */
function claudeProjectSlug(cwd: string): string {
  return path.resolve(cwd).replace(/[:\\/]/g, "-");
}

function findClaudeProjectDir(projectsDir: string, cwd: string): string | null {
  const slug = claudeProjectSlug(cwd);
  const exact = path.join(projectsDir, slug);
  try {
    if (fs.statSync(exact).isDirectory()) return exact;
  } catch {
    // 继续按大小写不敏感匹配（Windows 盘符/用户名大小写可能不同）。
  }
  const lower = slug.toLowerCase();
  let entries: string[];
  try {
    entries = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  const found = entries.find((name) => name.toLowerCase() === lower);
  return found ? path.join(projectsDir, found) : null;
}

function findInClaude(cwd: string, home: string, env: NodeJS.ProcessEnv): LocalSessionMatch | null {
  const base = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const projectsDir = path.join(base, "projects");
  const projectDir = findClaudeProjectDir(projectsDir, cwd);
  if (!projectDir) return null;
  let entries: string[];
  try {
    entries = fs.readdirSync(projectDir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return null;
  }
  const files = entries
    .map((name) => ({
      name,
      file: path.join(projectDir, name),
      mtime: fileMtime(path.join(projectDir, name)),
    }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const { name, file, mtime } of files) {
    const fromName = safeId(name.slice(0, -".jsonl".length));
    if (fromName) return { sessionId: fromName, source: file, modifiedAt: mtime };
  }
  return null;
}

function findInCodex(cwd: string, home: string, env: NodeJS.ProcessEnv): LocalSessionMatch | null {
  const base = path.join(env.CODEX_HOME?.trim() || path.join(home, ".codex"), "sessions");
  for (const file of listJsonlFiles(base)) {
    const head = parseJsonLine(readFirstLine(file));
    if (!head || head.type !== "session_meta") continue;
    const payload =
      head.payload && typeof head.payload === "object" && !Array.isArray(head.payload)
        ? (head.payload as Record<string, unknown>)
        : null;
    if (!payload || !sameCwd(payload.cwd, cwd)) continue;
    const id =
      safeId(payload.id) ??
      safeId(payload.session_id) ??
      // rollout-2026-01-01T...-<uuid>.jsonl
      safeId(/^rollout-.*-([0-9a-f-]{36})\.jsonl$/i.exec(path.basename(file))?.[1]);
    if (id) return { sessionId: id, source: file, modifiedAt: fileMtime(file) };
  }
  return null;
}

function findInOpencode(
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
): LocalSessionMatch | null {
  const dataDir = env.XDG_DATA_HOME?.trim()
    ? path.join(env.XDG_DATA_HOME.trim(), "opencode")
    : path.join(home, ".local", "share", "opencode");
  const dbPath = path.join(dataDir, "opencode.db");
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, directory, time_updated FROM session_v2 ORDER BY time_updated DESC LIMIT 200",
      )
      .all() as Array<{ id?: unknown; directory?: unknown; time_updated?: unknown }>;
    for (const row of rows) {
      if (!sameCwd(row.directory, cwd)) continue;
      const id = safeId(row.id);
      if (!id) continue;
      const updated = typeof row.time_updated === "number" ? row.time_updated : Date.now();
      return { sessionId: id, source: dbPath, modifiedAt: updated };
    }
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭或数据库被 Agent 改写时忽略。
    }
  }
  return null;
}

function resolveHome(options: LocalSessionLookupOptions, env: NodeJS.ProcessEnv): string {
  if (options.home) return options.home;
  if (process.platform === "win32" && env.USERPROFILE?.trim()) return env.USERPROFILE.trim();
  if (env.HOME?.trim()) return env.HOME.trim();
  return os.homedir();
}

function piSessionsRoot(home: string, env: NodeJS.ProcessEnv): string {
  return (
    env.PI_CODING_AGENT_SESSION_DIR?.trim() ||
    path.join(env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent"), "sessions")
  );
}

/** 按 sessionId 找 pi 本地会话文件（只按文件名筛，再核对首行，避免读消息内容）。 */
export function findPiSessionFile(
  sessionId: string,
  options: LocalSessionLookupOptions = {},
): { file: string; cwd?: string } | null {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  const env = options.env ?? process.env;
  const home = resolveHome(options, env);
  for (const file of listJsonlFiles(piSessionsRoot(home, env), 2000)) {
    if (!path.basename(file).includes(sessionId)) continue;
    const head = parseJsonLine(readFirstLine(file));
    if (!head || head.type !== "session" || head.id !== sessionId) continue;
    return {
      file,
      ...(typeof head.cwd === "string" && head.cwd ? { cwd: head.cwd } : {}),
    };
  }
  return null;
}

export type PiAcpRegistration = {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  mapFile: string;
};

/**
 * 把本地 pi 会话提前登记到 pi-acp 的 session-map。
 * 为什么需要：pi-acp 遇到没登记过的 sessionId 会同步扫描全部 pi 会话文件（本机 188 个/266MB）来找文件，
 * 扫描期间它的 ACP 请求循环被阻塞；机器冷启动或杀软扫描时可能超过 WeMind 的恢复超时（120s）。
 * 只写 pi-acp 的会话映射缓存，不改 pi 本体配置；找不到文件或写入失败时返回 null，仍走 pi-acp 自己的扫描兜底。
 */
export function registerPiAcpSessionMap(
  sessionId: string,
  options: LocalSessionLookupOptions = {},
): PiAcpRegistration | null {
  const found = findPiSessionFile(sessionId, options);
  if (!found) return null;
  const home = resolveHome(options, options.env ?? process.env);
  const mapFile = path.join(home, ".pi", "pi-acp", "session-map.json");
  let db: { version: 1; sessions: Record<string, unknown> } = { version: 1, sessions: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(mapFile, "utf-8")) as {
      version?: unknown;
      sessions?: unknown;
    };
    if (
      raw?.version === 1 &&
      raw.sessions &&
      typeof raw.sessions === "object" &&
      !Array.isArray(raw.sessions)
    ) {
      db = { version: 1, sessions: raw.sessions as Record<string, unknown> };
    }
  } catch {
    // 文件不存在/损坏时按空表重建；pi-acp 自己读坏文件也会当成空表。
  }
  const cwd = found.cwd ?? options.cwd ?? path.dirname(found.file);
  const entry = {
    sessionId,
    cwd,
    sessionFile: found.file,
    updatedAt: new Date().toISOString(),
  };
  try {
    db.sessions[sessionId] = entry;
    writeJsonAtomic(mapFile, db);
  } catch {
    return null;
  }
  return { sessionId, sessionFile: found.file, cwd, mapFile };
}

/** 按 agent 查找该工作目录最近的本地会话；不支持的 agent 返回 null。 */
export function findLatestLocalSession(
  agent: string,
  cwd: string,
  options: LocalSessionLookupOptions = {},
): LocalSessionMatch | null {
  const env = options.env ?? process.env;
  const home = resolveHome(options, env);
  switch (agent.trim()) {
    case "pi":
      return findInPi(cwd, home, env);
    case "claude-code":
      return findInClaude(cwd, home, env);
    case "codex":
      return findInCodex(cwd, home, env);
    case "opencode":
      return findInOpencode(cwd, home, env);
    default:
      return null;
  }
}
