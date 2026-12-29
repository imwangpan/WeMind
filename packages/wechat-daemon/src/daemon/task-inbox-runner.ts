import fs from "node:fs";
import path from "node:path";

import { taskInboxDir } from "../tasks/task-inbox.js";
import type { LeveledLog } from "../shared/io/leveled-log.js";

/** 收件箱命令执行方：由 daemon 注入 task-manager 的真实实现（测试可注入假实现）。 */
export type TaskInboxOps = {
  dispatch: (
    owner: string,
    text: string,
    opts: { cwd?: string; agentKey?: string; ackId?: string },
  ) => string;
  inject: (owner: string, text: string, id?: number, ackId?: string) => string | Promise<string>;
  stop: (
    owner: string,
    id?: number | "all" | number[],
    ackId?: string,
    mode?: "stop" | "end",
  ) => string;
  /** 把停在半路（待继续）的任务全部拉起来并行跑；返回给用户的回执文本。 */
  resumeAll: (owner: string, ackId?: string) => string | Promise<string>;
  /** 恢复已结束任务：带编号直接恢复，带关键词只列候选。 */
  restore: (owner: string, id?: number, query?: string, ackId?: string) => string | Promise<string>;
  /** 本地 Agent 把会话交给 WeMind。 */
  handoff: (
    owner: string,
    input: { sessionId: string; agent?: string; cwd?: string; summary?: string },
    ackId?: string,
  ) => string | Promise<string>;
  /** 把任务交回电脑继续。 */
  computerContinue: (owner: string, id: number, ackId?: string) => string | Promise<string>;
  writeAck: (ackId: string | undefined, text: string) => void;
  log: LeveledLog;
};

/**
 * 扫描 `task-inbox/`：按文件名（时间戳前缀）升序逐个读、分发到 task-manager、先删文件再执行。
 * 抽成注入式函数是为了让「坏文件丢弃 / 出错回 ack / 继续处理下一条」这些编排可单测（见 `task-inbox-runner.test.ts`）。
 */
export async function scanTaskInbox(
  dataDir: string,
  owner: string,
  ops: TaskInboxOps,
): Promise<void> {
  const dir = taskInboxDir(dataDir);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  } catch {
    return;
  } // 目录不存在/读失败：跳过
  if (!files.length) return;
  files.sort(); // 文件名带时间戳前缀，字典序即时间序
  for (const f of files) {
    const fp = path.join(dir, f);
    let cmd: {
      kind?: string;
      text?: string;
      cwd?: string;
      agent?: string;
      id?: number | string;
      ids?: unknown;
      query?: string;
      sessionId?: string;
      summary?: string;
      ack?: string;
      expiresAt?: number;
    };
    try {
      cmd = JSON.parse(fs.readFileSync(fp, "utf-8"));
    } catch {
      try {
        fs.unlinkSync(fp);
      } catch {
        /* ignore */
      }
      continue;
    } // 坏文件丢弃
    try {
      fs.unlinkSync(fp);
    } catch {
      /* ignore */
    } // 先删，避免重复处理
    try {
      // CLI 已超过自己的等待上限：不要再执行（否则 CLI 说没等到、daemon 却照做）。
      // 老 CLI 不传 expiresAt = 不设截止，与以前完全一样。
      if (
        typeof cmd.expiresAt === "number" &&
        Number.isFinite(cmd.expiresAt) &&
        Date.now() > cmd.expiresAt
      ) {
        ops.log("warn", "task-inbox: 命令已过期，跳过执行:", cmd.kind, f);
        ops.writeAck(
          cmd.ack === undefined ? undefined : String(cmd.ack),
          "❌ 这条命令已过期（CLI 已经不等了）",
        );
        continue;
      }
      if (cmd.kind === "dispatch") {
        // 答复由 task-manager 在**起进程有结果之后**发（达上限/起不来都是那时才知道），这里只把 ack id 递进去
        ops.log(
          "info",
          "local task dispatch:",
          ops
            .dispatch(owner, String(cmd.text ?? ""), {
              ...(cmd.cwd ? { cwd: String(cmd.cwd) } : {}),
              ...(cmd.agent ? { agentKey: String(cmd.agent) } : {}),
              ...(cmd.ack ? { ackId: String(cmd.ack) } : {}),
            })
            .slice(0, 60),
        );
      } else if (cmd.kind === "reply") {
        const id = Number(cmd.id) > 0 ? Number(cmd.id) : undefined;
        const ackId = cmd.ack === undefined ? undefined : String(cmd.ack);
        const r = await ops.inject(owner, String(cmd.text ?? ""), id, ackId);
        ops.log(
          "info",
          "local task reply:",
          id ? `#${id}` : "-",
          String(cmd.text ?? "").slice(0, 40),
          r.slice(0, 40),
        );
      } else if (cmd.kind === "resumeAll") {
        ops.log(
          "info",
          "local task resume-all:",
          (await ops.resumeAll(owner, cmd.ack === undefined ? undefined : String(cmd.ack))).slice(
            0,
            60,
          ),
        );
      } else if (cmd.kind === "restore") {
        const id = Number(cmd.id) > 0 ? Number(cmd.id) : undefined;
        const query = typeof cmd.query === "string" ? cmd.query : undefined;
        const ackId = cmd.ack === undefined ? undefined : String(cmd.ack);
        // 恢复要等恢复会话（最长几十秒甚至两分钟）；不能阻塞后面的 CLI 命令。
        // 结果仍由 restore 自己写 ack；异常在这里兜底写失败并记日志。
        void (async () => {
          try {
            const r = await ops.restore(owner, id, query, ackId);
            ops.log("info", "local task restore:", String(r).slice(0, 80));
          } catch (e) {
            ops.log("error", "local task restore error:", String(e));
            ops.writeAck(ackId, `❌ 恢复请求执行出错：${String(e)}`);
          }
        })();
      } else if (cmd.kind === "handoff") {
        const ackId = cmd.ack === undefined ? undefined : String(cmd.ack);
        const sessionId = typeof cmd.sessionId === "string" ? cmd.sessionId.trim() : "";
        void (async () => {
          try {
            const r = await ops.handoff(
              owner,
              {
                sessionId,
                ...(cmd.agent ? { agent: String(cmd.agent) } : {}),
                ...(cmd.cwd ? { cwd: String(cmd.cwd) } : {}),
                ...(cmd.summary ? { summary: String(cmd.summary) } : {}),
              },
              ackId,
            );
            ops.log("info", "local task handoff:", String(r).slice(0, 80));
          } catch (e) {
            ops.log("error", "local task handoff error:", String(e));
            ops.writeAck(ackId, `❌ 移交请求执行出错：${String(e)}`);
          }
        })();
      } else if (cmd.kind === "computerContinue") {
        const id = Number(cmd.id);
        if (!Number.isInteger(id) || id <= 0) {
          ops.writeAck(
            cmd.ack === undefined ? undefined : String(cmd.ack),
            "❌ 需要任务编号：wemind task-computer-continue <编号>",
          );
        } else {
          const ackId = cmd.ack === undefined ? undefined : String(cmd.ack);
          void (async () => {
            try {
              const r = await ops.computerContinue(owner, id, ackId);
              ops.log("info", `local task computer-continue(#${id}):`, String(r).slice(0, 80));
            } catch (e) {
              ops.log("error", `local task computer-continue(#${id}) error:`, String(e));
              ops.writeAck(ackId, `❌ 转电脑继续请求执行出错：${String(e)}`);
            }
          })();
        }
      } else if (cmd.kind === "stop" || cmd.kind === "end") {
        const ids = Array.isArray(cmd.ids)
          ? cmd.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
          : undefined;
        const target =
          ids !== undefined
            ? ids
            : cmd.id === "all"
              ? "all"
              : Number(cmd.id) > 0
                ? Number(cmd.id)
                : undefined;
        ops.log(
          "info",
          cmd.kind === "end" ? "local task end:" : "local task stop:",
          ops.stop(
            owner,
            target,
            cmd.ack === undefined ? undefined : String(cmd.ack),
            cmd.kind === "end" ? "end" : "stop",
          ),
        );
      } else {
        ops.log("warn", "unknown task-inbox cmd:", cmd.kind);
        ops.writeAck(
          cmd.ack === undefined ? undefined : String(cmd.ack),
          `❌ 不认识的任务命令：${cmd.kind}`,
        );
      }
    } catch (e) {
      ops.log("error", "task-inbox dispatch error:", String(e));
      ops.writeAck(
        cmd.ack === undefined ? undefined : String(cmd.ack),
        `❌ 命令执行出错：${String(e)}`,
      );
    }
  }
}
