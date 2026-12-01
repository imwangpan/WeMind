import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseJsonc } from "../agents/managed/agent-mcp.js";
import { warnForbiddenNativeMcp } from "../agents/managed/mcp-brain.js";
import { readHomeMode } from "../agents/config/home-mode.js";
import { mcpAdapterFor } from "../agents/managed/mcp-adapters.js";
import { agentEnv, authHint, prepareAgent, type ResolvedAgent } from "../agents/brain-agents.js";
import { spawnAgent } from "../shared/process/spawn-agent.js";
import { disposeAgentProcess } from "../shared/process/dispose-agent.js";
import { handleReverseRequest } from "./protocol/acp-reverse.js";
import { writeAcpFrame } from "./protocol/write-frame.js";
import { LineDecoder } from "../shared/io/line-decoder.js";

/**
 * 「大脑连通性自检」：真正起一个 ACP agent 进程并跑完 initialize / session/new 握手，用来证明「这个大脑不只是找得到，而且能跑通 ACP 握手」——比单纯「文件存在」更硬的证据。
 *
 * 用**临时副本目录**（避免污染真实配置与账号副本），结束后杀进程、删临时目录。
 * 供 `wemind brain check` 使用；不影响正在运行的 daemon（各起各的进程）。
 */
export type CheckResult = { ok: boolean; detail: string; ms: number; reply?: string };

export async function checkAgent(
  ag: ResolvedAgent,
  timeoutMs = 60_000,
  opts: { deep?: boolean; prompt?: string; dir?: string } = {},
): Promise<CheckResult> {
  const started = Date.now();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-brain-check-"));
  // 自检必须按账号真实的 homeMode 起进程：direct 下 agent 读真实配置，不能再把 CLAUDE_CONFIG_DIR
  // 指向临时副本（否则 claude-code 报 Authentication required，自检误报）。
  const direct = readHomeMode(opts.dir) === "direct";
  const env = agentEnv(ag, home, [], opts.dir, { direct }); // 父进程 env → 临时副本目录（direct 跳过）→ 预设 env → 预设 envDefaults
  if (direct) warnForbiddenNativeMcp(ag); // 真实配置里的微信 MCP 会额外起一个收消息实例，必须提示
  const envNote = direct
    ? "；direct 模式，自检使用真实配置（若配置里有微信 MCP，自检会额外起一个收消息实例）"
    : "";

  // 需要登录的 agent（DSH / Qoder）缺凭据会在 session/new 报认证失败——把凭据带进临时副本，否则自检会把「没登录」误报成「二进制不可用」。标识类文件（如 Qoder 的 machine_id）必须一致。
  const cfgDir = path.join(home, ag.configSubdir);
  for (const f of [...ag.credentialFiles, ...ag.identityFiles]) {
    try {
      const src = path.join(ag.realHome ?? "", f);
      if (!ag.realHome || !fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(path.join(cfgDir, f)), { recursive: true });
      fs.copyFileSync(src, path.join(cfgDir, f));
    } catch {
      /* best-effort */
    }
  }

  // 设置基底（settingsBase：Qoder / gemini 这类「设置与 MCP 同文件」的 agent）：与 daemon 副本一致地整份带模型/认证等非 MCP 设置。
  // 必须剥掉 MCP 段——自检会在临时目录里真起 agent，带上真实 MCP 等于启动第二个微信收消息实例（回环）。
  if (ag.settingsBase && ag.realHome) {
    try {
      const parsed = parseJsonc(fs.readFileSync(path.join(ag.realHome, ag.settingsBase), "utf-8"));
      if (parsed) {
        const base = parsed;
        mcpAdapterFor(ag).stripSettings(base);
        fs.mkdirSync(cfgDir, { recursive: true });
        fs.writeFileSync(
          path.join(cfgDir, ag.settingsBase),
          JSON.stringify(base, null, 2),
          "utf-8",
        );
      }
    } catch {
      /* best-effort（与 daemon 的 settingsBase 一致：缺失/损坏 → 交给 agent 的默认值） */
    }
  }

  // 与 daemon 的大脑副本对齐：配了 realProfile 的 agent（DSH）启动时就解析 profiles/<名>/cordis.patch.yml，
  // 语法错误会直接 exit 1（initialize 都不会发生）。不复制的话，坏 profile 上自检仍报 ✅，而 daemon 每条消息都起不来。
  const copyProfile = ag.hooks?.profile?.copyForManaged;
  if (copyProfile && ag.inherit && ag.realProfile && ag.realHome) {
    try {
      // 自检会真起一个 agent：MCP 条目全部剥掉，不能让第二个收消息实例被带进临时副本。
      copyProfile({
        agent: ag,
        realHome: ag.realHome,
        profile: ag.realProfile,
        targetHome: home,
        stripAllMcp: true,
      });
    } catch {
      /* best-effort（与 daemon 的 syncProfilePatch 一致） */
    }
  }

  let proc: ReturnType<typeof spawnAgent>;
  try {
    prepareAgent(ag); // 与 daemon 对齐：DSH 的 session-root patch 必须在 spawn 前存在
    proc = spawnAgent(ag, { cwd: home, env });
  } catch (e) {
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      detail: `无法启动 agent：${e instanceof Error ? e.message : String(e)}`,
      ms: Date.now() - started,
    };
  }

  const stdoutLines = new LineDecoder();
  const answer: string[] = [];
  let seq = 0;
  const pending = new Map<number, (frame: any) => void>();
  const settleAll = (msg: string): void => {
    for (const [id, done] of pending) {
      pending.delete(id);
      done({ id, error: { message: msg } });
    }
  };

  proc.stdout!.on("data", (d) => {
    for (const line of stdoutLines.push(d)) {
      let frame: any;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      // 反向请求（带 method + id）必须先应答；它与我们的请求 id 分属两个空间，数值可能撞车。
      // 以前这里只处理「响应」，agent 一发权限请求就没人回 → `brain check` 白等 60s，误报「不可用」。
      if (frame.method && frame.id !== undefined) {
        handleReverseRequest(frame, (payload) =>
          writeAcpFrame(proc.stdin, payload, (error) =>
            settleAll(`反向请求写回失败：${error.message}`),
          ),
        );
        continue;
      }
      if (frame.method === "session/update") {
        const update = frame.params?.update;
        if (
          update?.sessionUpdate === "agent_message_chunk" &&
          update?.content?.type === "text" &&
          typeof update.content.text === "string"
        )
          answer.push(update.content.text);
        continue;
      }
      if (typeof frame.id === "number" && pending.has(frame.id)) {
        const done = pending.get(frame.id)!;
        pending.delete(frame.id);
        done(frame);
      }
    }
  });
  const stderrTail: string[] = [];
  proc.stderr!.on("data", (d) => {
    stderrTail.push(d.toString());
    if (stderrTail.length > 20) stderrTail.shift();
  });
  proc.on("error", (e) => settleAll(`无法启动：${String(e)}`));
  proc.on("exit", (code) => settleAll(`进程已退出（code=${code}）`));
  proc.stdin.on("error", (e) => settleAll(`stdin 写入失败：${e.message}`));

  const req = (method: string, params: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      pending.set(id, (frame) => {
        clearTimeout(t);
        if (frame?.error)
          reject(
            new Error(typeof frame.error === "string" ? frame.error : JSON.stringify(frame.error)),
          );
        else resolve(frame?.result);
      });
      writeAcpFrame(proc.stdin, { jsonrpc: "2.0", id, method, params }, (error) => {
        const done = pending.get(id);
        if (!done) return;
        pending.delete(id);
        clearTimeout(t);
        reject(new Error(`${method} 写入失败：${error.message}`));
      });
    });

  try {
    await req("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const s = (await req("session/new", { cwd: home, mcpServers: [] })) as { sessionId?: string };
    // 没有 sessionId 就等于没有会话：daemon 第一条消息就会失败。以前这里照样报 ✅（detail 里只写 `sessionId=?`），自检失去意义。
    if (!s?.sessionId)
      throw new Error("session/new 没有返回 sessionId——agent 的 ACP 实现不完整，无法建立会话");
    // 预设声明了 sessionMode（免审批）就一并验证：不发这一步的话，模式不可用（如 claude-code 以 root 跑且没设 IS_SANDBOX=1）在这里永远显示 ✅
    let modeNote = "";
    if (ag.sessionMode) {
      try {
        await req("session/set_mode", { sessionId: s.sessionId, modeId: ag.sessionMode });
        modeNote = `，mode=${ag.sessionMode}`;
      } catch (e) {
        modeNote = `，但 session/set_mode ${ag.sessionMode} 失败（${e instanceof Error ? e.message : String(e)}）——免审批模式可能不可用，回合仍可跑但会按 agent 自己的审批流程走`;
      }
    }
    if (opts.deep) {
      const promptStarted = Date.now();
      await req("session/prompt", {
        sessionId: s.sessionId,
        prompt: [
          {
            type: "text",
            text: opts.prompt || "Reply with exactly: OK",
          },
        ],
      });
      const reply = answer.join("").trim();
      return {
        ok: true,
        detail: `ACP 握手成功（initialize + session/new，sessionId=${s.sessionId}${modeNote}）${envNote}；真实 prompt 成功（${Date.now() - promptStarted}ms）${reply ? `：${reply.slice(0, 160)}` : "（没有文本回复）"}`,
        ms: Date.now() - started,
        reply,
      };
    }
    return {
      ok: true,
      detail: `ACP 握手成功（initialize + session/new，sessionId=${s.sessionId}${modeNote}）${envNote}`,
      ms: Date.now() - started,
    };
  } catch (e) {
    // 只留末尾会把「Error: dsh: failed to parse overlay … YAMLException」这种头行切掉（栈尾看不出原因），
    // 所以同时保留第一行错误信息与末尾上下文。
    const all = stderrTail.join("").trim();
    const lines = all
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const head =
      lines.find((l) => /^(Error|YAMLException)\b/.test(l)) ??
      lines.find((l) => /failed to parse|YAMLException/i.test(l)) ??
      lines[0];
    const msg = e instanceof Error ? e.message : String(e);
    const hint = authHint(ag.name, msg);
    const tail = all.slice(-400);
    const detail = `${msg}${head ? `\n  stderr: ${head}` : ""}${tail && !head?.includes(tail.trim()) ? `\n  …${tail}` : ""}${hint ? `\n  提示：${hint}` : ""}`;
    return {
      ok: false,
      detail,
      ms: Date.now() - started,
    };
  } finally {
    // 有些 agent 会再拉起脱离进程树的子进程并继承 stdio；只杀直接子进程时，残留管道会让 CLI 一直不退出。
    // 自检已经拿到结论，主动杀进程树、关掉管道并 unref，避免 `agent check` 成功打印后仍挂住终端。
    disposeAgentProcess(proc);
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
