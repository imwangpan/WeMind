/**
 * 观察器：把「脚本动作 / 入站 / 出站 / 被拒 / daemon 日志」按发生顺序写成 JSONL。
 *
 * 只记录、不判断——断言交给读时间线的人或 AI（演练台不进 CI，不写死断言）。
 */

import fs from "node:fs";
import path from "node:path";

import type { SandboxEvent } from "./server.js";

export interface TranscriptEntry extends Record<string, unknown> {
  /** 相对启动的毫秒数，比绝对时间更适合看因果关系。 */
  ms: number;
}

export class Transcript {
  readonly path: string;
  private readonly startAt = Date.now();
  private readonly stream: fs.WriteStream;

  constructor(file: string) {
    this.path = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.stream = fs.createWriteStream(file, { flags: "a" });
  }

  /** 记一条自定义事件（script / note / snapshot / daemon …）。 */
  write(kind: string, data: Record<string, unknown> = {}): void {
    const entry: TranscriptEntry = { ms: Date.now() - this.startAt, kind, ...data };
    this.stream.write(`${JSON.stringify(entry)}\n`);
  }

  /** 把假服务端的事件原样落盘（`kind` 用作事件名本身）。 */
  fromServer(event: SandboxEvent): void {
    const { kind, ...rest } = event;
    this.write(kind, rest as Record<string, unknown>);
  }

  close(): void {
    this.stream.end();
  }
}
