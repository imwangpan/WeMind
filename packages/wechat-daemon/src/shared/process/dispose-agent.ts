import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { killChildProcess } from "./kill-tree.js";

/**
 * 结束 ACP 子进程并主动断掉三路 stdio。
 *
 * ACP agent 常会再拉起脱离进程树的孙进程；只杀直接子进程时，孙进程继承的管道会让 CLI
 * 成功打印后仍不退出。这里统一 taskkill 进程树（Windows）/ 整棵树 SIGKILL（POSIX）；
 * ACP 回合无法优雅取消，所以不等 SIGTERM 宽限期。随后 destroy 三路管道并 unref。
 * 调用方仍应只调用一次。
 */
export function disposeAgentProcess(
  proc: Pick<
    ChildProcessWithoutNullStreams,
    "pid" | "kill" | "stdin" | "stdout" | "stderr" | "unref"
  >,
): void {
  killChildProcess(proc);
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    try {
      stream.destroy();
    } catch {
      /* ignore */
    }
  }
  try {
    proc.unref();
  } catch {
    /* ignore */
  }
}
