import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { LineDecoder } from "../../shared/io/line-decoder.js";
import { disposeAgentProcess } from "../../shared/process/dispose-agent.js";
import { killChildProcess } from "../../shared/process/kill-tree.js";
import { spawnAgent, type SpawnableAgent } from "../../shared/process/spawn-agent.js";
import { writeAcpFrame } from "./write-frame.js";

/**
 * 一个 ACP agent 子进程的「连接」封装：spawn、按行解码、写帧、退出、stderr、杀进程。
 *
 * 这里刻意不碰 pending、会话、进程池和探针状态机——那些是调用方（brain / worker / probe）
 * 各自的协议逻辑。AcpProcess 只保证：旧进程的残留帧不会打到新连接上；写失败有回调；
 * 杀进程走统一实现，顺带收拾进程树。
 */

export type AcpExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
};

export type AcpProcessOptions = {
  agent: SpawnableAgent;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 每解出一帧就回调；JSON.parse 失败的行走 onUnparsedLine，不打断后续帧。 */
  onFrame: (frame: Record<string, any>) => void;
  onExit?: (exit: AcpExit) => void;
  onError?: (error: Error) => void;
  /** stdin 自身的 error（EPIPE 等）；不传则与改造前一样只靠 write 回调。 */
  onStdinError?: (error: Error) => void;
  onStderr?: (chunk: string) => void;
  /** stdout 上不是 JSON 的行（agent 偶尔往 stdout 打日志）。 */
  onUnparsedLine?: (line: string) => void;
};

export class AcpProcess {
  private childProcess?: ChildProcessWithoutNullStreams;
  private decoder = new LineDecoder();
  private spawned = false;
  private readonly exitPromise: Promise<void>;
  private resolveExit!: () => void;

  constructor(private readonly opts: AcpProcessOptions) {
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  get child(): ChildProcessWithoutNullStreams | undefined {
    return this.childProcess;
  }

  get pid(): number | undefined {
    return this.childProcess?.pid;
  }

  get alive(): boolean {
    const child = this.childProcess;
    return !!child && child.exitCode === null && child.signalCode === null && !child.killed;
  }

  spawn(): void {
    if (this.spawned) throw new Error("AcpProcess.spawn 只能调用一次");
    this.spawned = true;
    const proc = spawnAgent(this.opts.agent, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      // POSIX 上 ACP 子进程自成一个进程组，杀树时按组清理，避免漏掉后代。
      detached: process.platform !== "win32",
    });
    this.childProcess = proc;
    this.decoder = new LineDecoder();

    proc.stdout.on("data", (chunk: Buffer) => {
      // kill()/dispose() 之后旧进程仍可能吐最后一帧；连接已经换了，不能让它改新状态。
      if (this.childProcess !== proc) return;
      for (const line of this.decoder.push(chunk)) {
        let frame: Record<string, any>;
        try {
          frame = JSON.parse(line);
        } catch {
          this.opts.onUnparsedLine?.(line);
          continue;
        }
        this.opts.onFrame(frame);
      }
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      this.opts.onStderr?.(chunk.toString());
    });
    if (this.opts.onStdinError) {
      proc.stdin.on("error", (error: Error) => {
        this.opts.onStdinError?.(error);
      });
    }
    proc.on("exit", (code, signal) => {
      this.resolveExit();
      this.opts.onExit?.({ code, signal });
    });
    proc.on("error", (error) => {
      this.opts.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  }

  /** 写一帧；进程已不在或 stdin 不可写时返回 false 并回调 onError。 */
  write(payload: Record<string, unknown>, onError?: (error: Error) => void): boolean {
    const child = this.childProcess;
    if (!child) {
      onError?.(new Error("acp process not running"));
      return false;
    }
    return writeAcpFrame(child.stdin, payload, onError);
  }

  /**
   * 只杀进程，不主动 destroy 管道——调用方往往还要等 exit 事件收尾（探针会等）。
   * 杀完立即从连接上摘掉，避免旧进程残留帧。
   */
  kill(): void {
    const child = this.childProcess;
    this.childProcess = undefined;
    killChildProcess(child);
  }

  /** 等到进程真正退出（exit 事件）或超时；kill() 之后仍然有效。 */
  async waitForExit(timeoutMs = 2000): Promise<void> {
    if (!this.spawned) return;
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /** 杀进程 + destroy 三路 stdio + unref；可重复调用。 */
  dispose(): void {
    const child = this.childProcess;
    this.childProcess = undefined;
    if (child) disposeAgentProcess(child);
  }
}
