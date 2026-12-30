import fs from "node:fs";
import path from "node:path";

import { WEMIND_ROOT, createLogger } from "@wemind/wechat-ilink-core";

import { resolveAgentByName, type ResolvedAgent } from "../agents/brain-agents.js";
import { mcpAdapterForFile } from "../agents/managed/mcp-adapters.js";
import { agentRuntime } from "../agents/config/runtime.js";
import { ensureControlHub } from "./hub/manager.js";
import {
  HUB_DEFAULT_PORT,
  ensureHubToken,
  explicitHubPortFromEnv,
  readHubPort,
  readHubRuntime,
  readHubToken,
} from "./hub/state.js";

const log = createLogger("wechat-daemon/control-mcp");

export type ControlConfigInstallOptions = {
  cliEntry?: string;
  dryRun?: boolean;
  root?: string;
};

export type ControlConfigInstallResult = {
  agent: string;
  file: string;
  entry: ControlConfigEntry;
  before?: unknown;
  after?: unknown;
  backup?: string;
  changed: boolean;
  installed: boolean;
  matches: boolean;
  dryRun: boolean;
};

export type ControlConfigEntry = {
  name: string;
  definition: {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    type?: string;
    url?: string;
    headers?: Record<string, string>;
    [key: string]: unknown;
  };
};

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameValue(v, b[i]))
    );
  }
  if (isObject(a) && isObject(b)) {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    return ak.length === bk.length && ak.every((k, i) => k === bk[i] && sameValue(a[k], b[k]));
  }
  return false;
}

function sameEntry(a: unknown, b: unknown): boolean {
  if (!isObject(a) || !isObject(b)) return false;
  return sameValue(a, b);
}

function backupFile(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${file}.wemind-backup-${stamp}`;
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(file, backup);
  return backup;
}

function requireConfigAgent(agentName: string): { ag: ResolvedAgent; file: string } {
  const ag = resolveAgentByName(agentName);
  if (!ag.realHome) throw new Error(`Agent「${agentName}」没有可写入的配置目录。`);
  if (ag.mcpDelivery !== "config") {
    throw new Error(
      `Agent「${agentName}」使用 ACP 投递（mcpDelivery=${ag.mcpDelivery}），不需要写配置文件；` +
        `直接启动 daemon 即可自动注入。`,
    );
  }
  const rt = agentRuntime("brain", ag);
  if (rt.mode === "managed") {
    throw new Error("managed 模式会自动写副本配置，不需要手动 install；直接启动 daemon 即可。");
  }
  // direct 读取真实配置；catalogFile 才是 agent 实际加载 MCP 的文件（Cline 是 data/settings/...，
  // 不是 managed 副本用的 mcpConfigFile 相对路径）。
  const relative = ag.catalogFile || ag.mcpConfigFile || "settings/mcp.json";
  return {
    ag,
    file: path.resolve(rt.configDir, relative),
  };
}

export function hubEntryDefinition(
  root: string = WEMIND_ROOT,
  ag?: Pick<ResolvedAgent, "mcpHttpType">,
): ControlConfigEntry["definition"] {
  const type = ag?.mcpHttpType || "http";
  const hub = readHubRuntime(root);
  if (hub) {
    return {
      type,
      url: hub.url,
      headers: { Authorization: `Bearer ${hub.token}` },
    };
  }
  // hub 停止时 runtime 文件被删，但 token 已独立持久化；按配置的固定端口还原同一条目，
  // 这样 status/remove 不会因为 hub 暂时没跑就误判成“已过期”。
  const token = readHubToken(root);
  if (!token) return {};
  // 优先显式环境变量；否则用上次实际监听并持久化的端口（自定义端口停 hub 后也能比对一致），最后才回退默认端口。
  const port = explicitHubPortFromEnv() ?? readHubPort(root) ?? HUB_DEFAULT_PORT;
  return {
    type,
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { Authorization: `Bearer ${token}` },
  };
}

export function buildEntry(
  opts: ControlConfigInstallOptions,
  root: string = opts.root ?? WEMIND_ROOT,
  ag?: Pick<ResolvedAgent, "mcpHttpType">,
): ControlConfigEntry {
  if (opts.dryRun) {
    // dry-run 不能拉起 hub；只确保 token 已持久化，用于生成与真实安装一致的预览。
    ensureHubToken(root);
  } else {
    const ensured = ensureControlHub({ cliPath: opts.cliEntry ?? process.argv[1], root });
    if (!ensured.ok) throw new Error(ensured.msg);
  }
  const definition = hubEntryDefinition(root, ag);
  if (!definition.url) throw new Error("控制 MCP hub 还没就绪，无法生成 HTTP 配置。");
  return { name: "wemind_control", definition };
}

/** 测试与 CLI 共用的底层写入；调用方负责解析 agent 与配置路径。 */
export function installControlConfigAt(
  ag: ResolvedAgent,
  file: string,
  entry: ControlConfigEntry,
  opts: { dryRun?: boolean } = {},
): ControlConfigInstallResult {
  const adapter = mcpAdapterForFile(ag, file);
  const current = adapter.readCatalog(file);
  const before = current[entry.name];
  const matched = before !== undefined && sameEntry(before, entry.definition);
  const changed = !matched;
  const next = { ...current, [entry.name]: entry.definition };

  let backup: string | undefined;
  if (!opts.dryRun && changed) {
    backup = backupFile(file);
    adapter.writeCatalog(file, next);
    log.info(`已写入控制 MCP「${entry.name}」→ ${file}${backup ? `（备份 ${backup}）` : ""}`);
  }

  return {
    agent: ag.name,
    file,
    entry,
    before,
    after: next[entry.name],
    backup,
    changed,
    installed: before !== undefined,
    matches: matched,
    dryRun: !!opts.dryRun,
  };
}

/** 从 direct 的真实配置里移除 `wemind_control`；不触碰其它 MCP。 */
export function removeControlConfigAt(
  ag: ResolvedAgent,
  file: string,
  entry: ControlConfigEntry,
): ControlConfigInstallResult {
  const adapter = mcpAdapterForFile(ag, file);
  const current = adapter.readCatalog(file);
  const before = current[entry.name];
  if (before === undefined) {
    return {
      agent: ag.name,
      file,
      entry,
      changed: false,
      installed: false,
      matches: false,
      dryRun: false,
    };
  }
  const next = { ...current };
  delete next[entry.name];
  const backup = backupFile(file);
  adapter.writeCatalog(file, next);
  log.info(`已移除控制 MCP「${entry.name}」← ${file}（备份 ${backup}）`);
  return {
    agent: ag.name,
    file,
    entry,
    before,
    backup,
    changed: true,
    installed: true,
    matches: false,
    dryRun: false,
  };
}

export function controlConfigStatusAt(
  ag: ResolvedAgent,
  file: string,
  entry: ControlConfigEntry,
): ControlConfigInstallResult {
  const current = mcpAdapterForFile(ag, file).readCatalog(file);
  const before = current[entry.name];
  return {
    agent: ag.name,
    file,
    entry,
    before,
    changed: before !== undefined && !sameEntry(before, entry.definition),
    installed: before !== undefined,
    matches: before !== undefined && sameEntry(before, entry.definition),
    dryRun: false,
  };
}

/**
 * 把 `wemind_control` 写进一个 `mcpDelivery: "config"` Agent 的真实配置。
 *
 * 只用于 direct。managed 由 ensureBrainHome 自动写副本；这里拒绝执行，避免写到一个
 * 下次启动就会被覆盖的位置。写入前备份，写入本身由 McpAdapter 的严格读取 + 原子写保证
 * 不会丢掉配置里的其它键；文件语法坏了会直接报错，不覆盖。
 */
export function installControlConfig(
  agentName: string,
  opts: ControlConfigInstallOptions = {},
): ControlConfigInstallResult {
  const { ag, file } = requireConfigAgent(agentName);
  const entry = buildEntry(opts, undefined, ag);
  return installControlConfigAt(ag, file, entry, { dryRun: opts.dryRun });
}

/** 从 direct 的真实配置里移除 `wemind_control`；不触碰其它 MCP。 */
export function removeControlConfig(agentName: string): ControlConfigInstallResult {
  const { ag, file } = requireConfigAgent(agentName);
  return removeControlConfigAt(ag, file, {
    name: "wemind_control",
    definition: hubEntryDefinition(undefined, ag),
  });
}

export function controlConfigStatus(agentName: string): ControlConfigInstallResult {
  const { ag, file } = requireConfigAgent(agentName);
  return controlConfigStatusAt(ag, file, {
    name: "wemind_control",
    definition: hubEntryDefinition(undefined, ag),
  });
}
