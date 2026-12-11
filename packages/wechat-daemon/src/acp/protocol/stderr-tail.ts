/**
 * 采集子进程最后几行 stderr：进程异常退出（code≠0 / 被信号杀）时打出来排障。
 *
 * 为什么需要：`exited code=1` 几乎不含信息——`process.exit(1)`、未捕获异常、ACP 连接关闭后框架退出
 * 都会变成 1。真正的原因通常在 stderr 最后几十行（异常栈 / 断言失败原文），而 `onStderr` 以前是
 * `() => { /* ignore *\/ }`，这些内容直接被丢了。这里只留尾部：正常运行时零日志噪声，
 * 退出时才把线索一次性写出来。
 *
 * 三个必须处理好的细节：
 * 1. **跨块残行**：`stderr` 的 `data` 块不按行切，必须拿 `carry` 把上块末尾的半行拼到下一块；
 * 2. **纯空白行保留**：异常栈里的缩进空行是结构的一部分，不能和「真的没内容」一起丢；
 * 3. **退出排空**：`exit` 事件可能早于最后几个 `data` 块，退出时先同步 `drain()` 再补短窗口等待。
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";

/** 默认保留最后 20 行：够看到异常栈的类型与首帧，又不会把整份日志灌进 daemon.log。 */
export const STDERR_TAIL_LINES = 20;

export class StderrTailer {
  private tail: string[] = [];
  private carry = ""; // 上块末尾没换行的半行
  private drained = false;
  private readonly lines: number;

  constructor(lines = STDERR_TAIL_LINES) {
    this.lines = lines;
  }

  /** 供 `AcpProcessOptions.onStderr` 直接接上。 */
  push = (chunk: string): void => {
    if (this.drained || !chunk) return;
    const parts = (this.carry + chunk).split(/\r?\n/);
    this.carry = parts.pop() ?? ""; // 最后一段还没换行，留到下一块
    for (const line of parts) {
      if (!line) continue; // 真的空行（连续换行）不进尾部
      this.tail.push(line);
      if (this.tail.length > this.lines) this.tail.shift();
    }
  };

  /** 退出后调用：把管道里还没消费的部分排空，之后到达的块一律忽略。 */
  drain(child: ChildProcessWithoutNullStreams | undefined): void {
    if (this.drained) return;
    this.drained = true;
    const stream = child?.stderr;
    if (stream && !stream.destroyed && !stream.readableEnded) {
      let rest = "";
      try {
        let piece: string | Buffer | null;
        // 同步排空当前可读缓冲；`read()` 返回 null 即到底
        while ((piece = stream.read()) !== null) rest += piece.toString();
      } catch {
        rest = ""; // 流已被销毁：已有的 tail 就够了
      }
      if (rest) this.push(rest);
    }
    if (this.carry.trim()) this.tail.push(this.carry); // 没有收尾换行的最后一行
    this.carry = "";
    while (this.tail.length > this.lines) this.tail.shift();
  }

  /** 尾部文本（没有内容时返回空串）。 */
  text(): string {
    return this.tail.join("\n");
  }

  get size(): number {
    return this.tail.length;
  }

  /**
   * 退出时一次调用：排空剩余流，仍为空则短等一拍（exit 事件通常早于最后几个 `data` 块）。
   * 返回可直接打进日志的尾部文本；一个字都没有时返回一句标记，不返回空串（避免日志行只有冒号）。
   */
  onExit(child: ChildProcessWithoutNullStreams | undefined, graceMs = 600): Promise<string> {
    this.drain(child);
    if (this.tail.length) return Promise.resolve(this.text());
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve(this.tail.length ? this.text() : "(stderr 无输出)");
      }, graceMs);
      timer.unref?.();
    });
  }
}
