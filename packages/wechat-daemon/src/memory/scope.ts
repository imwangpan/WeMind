/**
 * 项目作用域解析：`global` 或 `project:<key>`。
 *
 * 有 git remote 时用规范化后的 remote（如 `github.com/owner/repo`），没有时用
 * `dir:<目录名>-<绝对路径 sha256 前 8 位>`。不把本机完整路径写进 scope，避免导出泄露路径。
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const GLOBAL_SCOPE = "global";

/** 把 git remote URL 规范化为 `host/owner/repo`；无法识别返回 null。 */
export function normalizeGitRemote(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  // scp 风格：git@github.com:owner/repo.git
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(value);
  let host: string;
  let rest: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      host = url.hostname.toLowerCase();
      rest = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else if (scp && !/^[A-Za-z]:[\\/]/.test(value)) {
    host = scp[1]!.toLowerCase();
    rest = scp[2]!;
  } else {
    return null;
  }
  rest = rest
    .replace(/^\/+/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = rest.split("/").filter(Boolean);
  if (!host || parts.length < 2) return null;
  return `${host}/${parts.join("/")}`;
}

const GIT_KEY_TTL_MS = 60_000;
const gitKeyCache = new Map<string, { key: string | null; at: number }>();

/** 在 cwd 向上查 `.git` 并读 origin；不是 git 仓库或没有 origin 返回 null。 */
export function gitProjectKey(cwd: string): string | null {
  let dir: string;
  try {
    const real = fs.realpathSync(cwd);
    if (!fs.statSync(real).isDirectory()) return null;
    dir = real;
  } catch {
    return null;
  }
  // 先确认属于某个 git 工作树（`.git` 可能是目录，也可能是 worktree 的 gitdir 文件）。
  let root: string | null = null;
  let cur = dir;
  for (;;) {
    if (fs.existsSync(path.join(cur, ".git"))) {
      root = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!root) return null;
  // 每回合都可能解析多个回合的 cwd：短时缓存 git 结果，避免同步 git 反复阻塞事件循环。
  const cached = gitKeyCache.get(root);
  if (cached && Date.now() - cached.at < GIT_KEY_TTL_MS) return cached.key;
  try {
    const out = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const key = normalizeGitRemote(out);
    gitKeyCache.set(root, { key, at: Date.now() });
    return key;
  } catch {
    gitKeyCache.set(root, { key: null, at: Date.now() });
    return null;
  }
}

/** 目录 → 项目 key（不含 `project:` 前缀）。 */
export function projectKeyFromCwd(cwd: string): string {
  const git = gitProjectKey(cwd);
  if (git) return git;
  let abs: string;
  try {
    const real = fs.realpathSync(cwd);
    abs = real;
  } catch {
    abs = path.resolve(cwd);
  }
  const base = path.basename(abs).replace(/[^\p{L}\p{N}._-]+/gu, "-") || "dir";
  // 只在大小写不敏感的平台折叠大小写；Linux 上 `/project` 与 `/Project` 是不同目录。
  const hashInput = process.platform === "win32" ? abs.toLowerCase() : abs;
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 8);
  return `dir:${base}-${hash}`;
}

/** cwd → `project:<key>`。 */
export function projectScopeFromCwd(cwd: string): string {
  return `project:${projectKeyFromCwd(cwd)}`;
}

/** 校验并规范化 scope 输入；不合法返回 null。 */
export function normalizeScope(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  if (s === GLOBAL_SCOPE) return GLOBAL_SCOPE;
  if (s === "project") return "project";
  if (s.startsWith("project:")) {
    const key = s.slice("project:".length).trim();
    if (!key || key.length > 200 || /[\r\n\0]/.test(key)) return null;
    return `project:${key}`;
  }
  return null;
}

/** 解析用户/Agent 传入的 scope；`project` 省略为当前项目，无项目时用 global。 */
export function resolveScope(
  raw: unknown,
  cwd: string | undefined,
  opts: { defaultGlobal?: boolean } = {},
): string {
  if (raw === undefined || raw === null || raw === "" || raw === "auto") {
    if (opts.defaultGlobal) return GLOBAL_SCOPE;
    if (cwd) return projectScopeFromCwd(cwd);
    return GLOBAL_SCOPE;
  }
  const n = normalizeScope(raw);
  if (!n)
    throw new Error(`无效的 scope：「${String(raw)}」（可用 global / project / project:<key>）`);
  if (n === "project") {
    if (!cwd) return GLOBAL_SCOPE;
    return projectScopeFromCwd(cwd);
  }
  return n;
}

/** 周复盘/搜索时筛选用：把 scope 参数转成 SQL 过滤集合。 */
export function resolveScopeFilter(
  raw: unknown,
  cwd: string | undefined,
): { kind: "all" } | { kind: "one"; scope: string } | { kind: "set"; scopes: string[] } {
  if (raw === undefined || raw === null || raw === "" || raw === "auto") {
    const scopes = [GLOBAL_SCOPE];
    if (cwd) scopes.push(projectScopeFromCwd(cwd));
    return { kind: "set", scopes };
  }
  if (raw === "all") return { kind: "all" };
  if (raw === "global") return { kind: "one", scope: GLOBAL_SCOPE };
  if (raw === "project") {
    if (!cwd) return { kind: "one", scope: GLOBAL_SCOPE };
    return { kind: "one", scope: projectScopeFromCwd(cwd) };
  }
  const n = normalizeScope(raw);
  if (!n)
    throw new Error(
      `无效的 scope：「${String(raw)}」（可用 all / auto / global / project / project:<key>）`,
    );
  const expanded = n === "project" ? (cwd ? projectScopeFromCwd(cwd) : GLOBAL_SCOPE) : n;
  return { kind: "one", scope: expanded };
}

/** scope 的项目 key（global 返回 undefined）。 */
export function scopeProjectKey(scope: string): string | undefined {
  return scope.startsWith("project:") ? scope.slice("project:".length) : undefined;
}
