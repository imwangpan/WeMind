/**
 * 收摊时清掉 Agent 侧的历史会话。
 *
 * 为什么需要：daemon 的会话指针在 `<dataDir>` 里，软重置会清掉，所以本轮不会接上一次的对话；
 * 但 Agent 自己按 **cwd** 存了一份会话文件（pi 在 `~/.pi/agent/sessions/`），沙箱跑过的对话会留在
 * 用户真实的 Agent 历史里。演练台不该越界去删那些文件，而是问 Agent 自己：「这个 cwd 下有哪些会话？」
 *
 * 走的是 ACP 的 unstable 扩展 `session/list` + `session/delete`（pi-acp 在 initialize 的
 * `agentCapabilities.sessionCapabilities` 里声明，见 pi-acp dist 的 initialize/deleteSession 实现）。
 * 换 agent 时靠能力声明自动适配：没声明就跳过并打印一行，不会静默假装清理过。
 */

import fs from "node:fs";
import path from "node:path";

import { spawnAgent } from "../../../packages/wechat-daemon/src/shared/process/spawn-agent.js";

export interface CleanupResult {
  /** 实际用的适配器命令（找不到定义文件时是 `<agent>-acp`）。 */
  adapter: string;
  /** 是否声明了删除能力；false 时下面几个数字都是 0。 */
  supported: boolean;
  listed: number;
  deleted: number;
  /** 失败原因（不抛，清理是尽力而为）。 */
  error?: string;
}

interface AcpSession {
  sessionId: string;
  cwd?: string;
}

/** 从 agent 定义里取适配器命令（与 daemon 用的是同一份数据，不重复维护）。 */
export function adapterCommand(repoRoot: string, agent: string): { bin: string; shell: boolean } {
  const file = path.join(
    repoRoot,
    "packages/wechat-daemon/src/agents/definitions",
    `${agent}.json`,
  );
  try {
    const def = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      bin?: string;
      binWin?: string;
      shell?: boolean;
    };
    const bin = process.platform === "win32" ? (def.binWin ?? def.bin) : def.bin;
    if (bin) return { bin, shell: def.shell === true };
  } catch {
    /* 没有定义文件就走下面的兜底 */
  }
  return { bin: `${agent}-acp`, shell: process.platform === "win32" };
}

/**
 * 起一个只用于清理的适配器进程：initialize → session/list（按 cwd）→ 逐个 session/delete → 退出。
 * 任何一步失败都只记 `error` 返回，不抛。
 */
export async function cleanAgentSessions(options: {
  repoRoot: string;
  agent: string;
  cwd: string;
}): Promise<CleanupResult> {
  const { bin, shell } = adapterCommand(options.repoRoot, options.agent);
  const result: CleanupResult = { adapter: bin, supported: false, listed: 0, deleted: 0 };
  if (!fs.existsSync(options.cwd)) {
    result.error = `brain 工作区不存在：${options.cwd}`;
    return result;
  }
  // 起子进程走统一入口：Windows 的 `.cmd` 经 shell 时要逐条加引号，并禁止从 cwd 解析裸命令名。
  const child = spawnAgent(
    { bin, args: [], shell },
    { cwd: options.cwd, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  let buffer = "";
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (e: Error) => void }>();
  let seq = 0;
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      let frame: any;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof frame.id === "number" && waiting.has(frame.id)) {
        const pending = waiting.get(frame.id)!;
        waiting.delete(frame.id);
        if (frame.error) pending.reject(new Error(JSON.stringify(frame.error)));
        else pending.resolve(frame.result);
      }
    }
  });
  const request = (method: string, params: unknown, timeoutMs = 20_000): Promise<any> =>
    new Promise((resolve, reject) => {
      seq += 1;
      const id = seq;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      waiting.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const stop = (): void => {
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    setTimeout(() => child.kill(), 300).unref?.();
  };
  try {
    const init = await request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: {} },
      30_000,
    );
    result.supported = Boolean(init?.agentCapabilities?.sessionCapabilities?.delete);
    if (!result.supported) {
      stop();
      return result;
    }
    let cursor: string | null = null;
    const sessions: AcpSession[] = [];
    do {
      const page = await request("session/list", { cwd: options.cwd, cursor });
      for (const s of (page?.sessions ?? []) as AcpSession[]) sessions.push(s);
      cursor = typeof page?.nextCursor === "string" ? page.nextCursor : null;
    } while (cursor);
    result.listed = sessions.length;
    for (const s of sessions) {
      await request("session/delete", { sessionId: s.sessionId });
      result.deleted += 1;
    }
  } catch (e) {
    result.error = `${e instanceof Error ? e.message : String(e)}${stderr ? `（适配器 stderr：${stderr.trim().split("\n").slice(-2).join(" | ")}）` : ""}`;
  } finally {
    stop();
  }
  return result;
}
