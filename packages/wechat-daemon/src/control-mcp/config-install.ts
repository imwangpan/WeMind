import fs from "node:fs";
import path from "node:path";

import { createLogger } from "@wemind/wechat-ilink-core";

import { resolveAgentByName, type ResolvedAgent } from "../agents/brain-agents.js";
import { mcpAdapterForFile, mcpConfigPath } from "../agents/managed/mcp-adapters.js";
import { agentRuntime } from "../agents/config/runtime.js";
import { controlBrainConfigEntry } from "../agents/managed/mcp-brain.js";
import { pickKey } from "../cli/cli-context.js";

const log = createLogger("wechat-daemon/control-mcp");

export type ControlConfigInstallOptions = {
  key?: string;
  cliEntry?: string;
  dryRun?: boolean;
};

export type ControlConfigInstallResult = {
  agent: string;
  file: string;
  key: string;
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
  definition: { command: string; args: string[]; env?: Record<string, string> };
};

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function sameEnv(a: unknown, b: unknown): boolean {
  const aa = isObject(a) ? a : {};
  const bb = isObject(b) ? b : {};
  const ak = Object.keys(aa).sort();
  const bk = Object.keys(bb).sort();
  return ak.length === bk.length && ak.every((k, i) => k === bk[i] && aa[k] === bb[k]);
}

function sameEntry(a: unknown, b: unknown): boolean {
  if (!isObject(a) || !isObject(b)) return false;
  const aa = a as { command?: unknown; args?: unknown; env?: unknown };
  const bb = b as { command?: unknown; args?: unknown; env?: unknown };
  if (!Array.isArray(aa.args) || !Array.isArray(bb.args)) return false;
  const aArgs = aa.args;
  const bArgs = bb.args;
  return (
    aa.command === bb.command &&
    aArgs.length === bArgs.length &&
    aArgs.every((v, i) => v === bArgs[i]) &&
    sameEnv(aa.env, bb.env)
  );
}

function backupFile(file: string): string | undefined {
  if (!fs.existsSync(file)) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${file}.wemind-backup-${stamp}`;
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(file, backup);
  return backup;
}

function requireConfigAgent(
  agentName: string,
  keySelector?: string,
): { ag: ResolvedAgent; file: string; key: string } {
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
  return { ag, file: mcpConfigPath(ag, rt.configDir), key: pickKey(keySelector) };
}

function buildEntry(
  opts: ControlConfigInstallOptions,
  key: string,
): { name: string; definition: { command: string; args: string[] } } {
  const entry = controlBrainConfigEntry(opts.cliEntry, process.env, key, true);
  if (!entry) {
    throw new Error("当前 CLI 入口不是构建后的 .js，无法生成 proxy 命令；请先 npm run build。");
  }
  return entry;
}

/** 测试与 CLI 共用的底层写入；调用方负责解析 agent、路径和账号 key。 */
export function installControlConfigAt(
  ag: ResolvedAgent,
  file: string,
  key: string,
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
    key,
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
  key: string,
  entry: ControlConfigEntry,
): ControlConfigInstallResult {
  const adapter = mcpAdapterForFile(ag, file);
  const current = adapter.readCatalog(file);
  const before = current[entry.name];
  if (before === undefined) {
    return {
      agent: ag.name,
      file,
      key,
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
    key,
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
  key: string,
  entry: ControlConfigEntry,
): ControlConfigInstallResult {
  const current = mcpAdapterForFile(ag, file).readCatalog(file);
  const before = current[entry.name];
  return {
    agent: ag.name,
    file,
    key,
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
  const { ag, file, key } = requireConfigAgent(agentName, opts.key);
  const entry = buildEntry(opts, key);
  return installControlConfigAt(ag, file, key, entry, { dryRun: opts.dryRun });
}

/** 从 direct 的真实配置里移除 `wemind_control`；不触碰其它 MCP。 */
export function removeControlConfig(
  agentName: string,
  keySelector?: string,
): ControlConfigInstallResult {
  const { ag, file, key } = requireConfigAgent(agentName, keySelector);
  const entry = buildEntry({}, key);
  return removeControlConfigAt(ag, file, key, entry);
}

export function controlConfigStatus(
  agentName: string,
  keySelector?: string,
): ControlConfigInstallResult {
  const { ag, file, key } = requireConfigAgent(agentName, keySelector);
  const entry = buildEntry({}, key);
  return controlConfigStatusAt(ag, file, key, entry);
}
