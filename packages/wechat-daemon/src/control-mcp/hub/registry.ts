import fs from "node:fs";
import path from "node:path";

import { WEMIND_ROOT } from "@wemind/wechat-ilink-core";
import { readControlRuntimeFile } from "../shared/runtime.js";
import { CONTROL_RUNTIME_FILE, type ControlRuntime } from "../shared/protocol.js";
import {
  CLI_PID_MARKERS,
  commandLines,
  identifyProcess,
} from "../../shared/process/proc-identity.js";

export type HubAccountTarget = {
  key: string;
  label: string;
  dataDir: string;
  runtime: ControlRuntime | null;
  running: boolean;
};

export function hubRoot(root: string = WEMIND_ROOT): string {
  return root;
}

export function accountsRegistryPath(root: string = WEMIND_ROOT): string {
  return path.join(root, "accounts.json");
}

export function loadRegistryFile(root: string = WEMIND_ROOT): {
  default?: string;
  accounts: Record<
    string,
    { key?: string; label?: string; addedAt?: number; botId?: string; userId?: string }
  >;
} {
  try {
    const parsed = JSON.parse(fs.readFileSync(accountsRegistryPath(root), "utf-8")) as {
      default?: string;
      accounts?: Record<
        string,
        { key?: string; label?: string; addedAt?: number; botId?: string; userId?: string }
      >;
    };
    if (!parsed || typeof parsed !== "object" || !parsed.accounts) return { accounts: {} };
    return {
      ...(typeof parsed.default === "string" ? { default: parsed.default } : {}),
      accounts: parsed.accounts,
    };
  } catch {
    return { accounts: {} };
  }
}

export function listHubAccounts(root: string = WEMIND_ROOT): HubAccountTarget[] {
  const reg = loadRegistryFile(root);
  return Object.entries(reg.accounts)
    .map(([key, meta]) => {
      const dataDir = path.join(root, key);
      const runtime = readControlRuntimeFile(path.join(dataDir, CONTROL_RUNTIME_FILE));
      return {
        key,
        label: meta.label || key,
        dataDir,
        runtime,
        running: runtime ? runtimePidAlive(runtime) : false,
      };
    })
    .sort(
      (a, b) =>
        (reg.accounts[a.key]?.addedAt ?? 0) - (reg.accounts[b.key]?.addedAt ?? 0) ||
        a.key.localeCompare(b.key),
    );
}

export function hubDefaultKey(root: string = WEMIND_ROOT): string | undefined {
  const reg = loadRegistryFile(root);
  if (reg.default && reg.accounts[reg.default]) return reg.default;
  const accs = listHubAccounts(root);
  return accs.length ? accs[0]!.key : undefined;
}

export function runtimePidAlive(runtime: ControlRuntime): boolean {
  if (!Number.isInteger(runtime.pid) || runtime.pid <= 0) return false;
  // pid 会被复用：只探活会把别的进程误认成 daemon。确认是 other 才算退出；unknown（查不到命令行）不能当 other。
  return identifyProcess(runtime.pid, CLI_PID_MARKERS, commandLines([runtime.pid])) !== "other";
}

export function resolveHubAccount(
  selector: string | undefined,
  root: string = WEMIND_ROOT,
): { key: string; label: string; dataDir: string } {
  const accounts = listHubAccounts(root);
  if (!accounts.length) {
    throw new Error("没有指定账号，且还没有登录任何账号。先运行 wemind login。");
  }
  if (selector !== undefined) {
    if (selector.trim() === "") throw new Error("账号选择不能为空。");
    const exact = accounts.find((a) => a.key === selector);
    if (exact) return { key: exact.key, label: exact.label, dataDir: exact.dataDir };
    const byLabel = accounts.filter((a) => a.label === selector);
    if (byLabel.length === 1) {
      const a = byLabel[0]!;
      return { key: a.key, label: a.label, dataDir: a.dataDir };
    }
    if (byLabel.length > 1) {
      throw new Error(
        `账号名「${selector}」对应多个账号，请改传 key：${byLabel.map((a) => a.key).join("、")}。`,
      );
    }
    const avail = accounts.map((a) => `${a.key}（${a.label}）`).join("、");
    throw new Error(`找不到账号「${selector}」。可用账号：${avail}`);
  }
  const key = hubDefaultKey(root);
  if (!key) {
    throw new Error("没有指定账号，且还没有登录任何账号。先运行 wemind login。");
  }
  const found = accounts.find((a) => a.key === key);
  if (!found) throw new Error("没有指定账号，且还没有登录任何账号。先运行 wemind login。");
  return { key: found.key, label: found.label, dataDir: found.dataDir };
}
