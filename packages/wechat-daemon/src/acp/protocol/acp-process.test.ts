import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcpProcess } from "./acp-process.js";

const { spawnAgentMock } = vi.hoisted(() => ({ spawnAgentMock: vi.fn() }));
vi.mock("../../shared/process/spawn-agent.js", () => ({ spawnAgent: spawnAgentMock }));

type FakeChild = EventEmitter & {
  pid?: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
  unref: ReturnType<typeof vi.fn>;
};

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  child.unref = vi.fn();
  return child;
}

function make(overrides: Partial<ConstructorParameters<typeof AcpProcess>[0]> = {}) {
  const child = fakeChild();
  spawnAgentMock.mockReturnValue(child);
  const frames: Record<string, any>[] = [];
  const exits: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];
  const errors: Error[] = [];
  const unparsed: string[] = [];
  const proc = new AcpProcess({
    agent: { bin: "fake-agent", args: [], shell: false },
    cwd: "/tmp",
    env: process.env,
    onFrame: (frame) => frames.push(frame),
    onExit: (exit) => exits.push(exit),
    onError: (error) => errors.push(error),
    onUnparsedLine: (line) => unparsed.push(line),
    ...overrides,
  });
  proc.spawn();
  return { proc, child, frames, exits, errors, unparsed };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

beforeEach(() => {
  spawnAgentMock.mockReset();
});

describe("AcpProcess", () => {
  it("spawn 时按平台显式设置 detached（POSIX 独立进程组）", () => {
    make();
    expect(spawnAgentMock).toHaveBeenCalledWith(
      { bin: "fake-agent", args: [], shell: false },
      expect.objectContaining({
        cwd: "/tmp",
        env: process.env,
        detached: process.platform !== "win32",
      }),
    );
  });

  it("alive 只在进程未退出、未被信号终止且未被 kill 时为 true", () => {
    const { proc, child } = make();
    expect(proc.alive).toBe(true);
    proc.child?.kill();
    expect(proc.alive).toBe(false);
    child.killed = false;
    child.signalCode = "SIGKILL";
    expect(proc.alive).toBe(false);
  });

  it("按行解帧：跨 chunk 的行能拼起来，非 JSON 行走 onUnparsedLine", async () => {
    const { child, frames, unparsed } = make();
    child.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\nnot json\n{"jsonrpc":"2.0","id":');
    child.stdout.write('2,"result":{"ok":true}}\n');
    await flush();
    expect(frames).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: { ok: true } },
    ]);
    expect(unparsed).toEqual(["not json"]);
  });

  it("write 写一行 JSON，返回 true", async () => {
    const { proc, child } = make();
    const chunks: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    expect(proc.write({ jsonrpc: "2.0", id: 7, method: "initialize" })).toBe(true);
    await flush();
    expect(chunks.join("")).toBe('{"jsonrpc":"2.0","id":7,"method":"initialize"}\n');
  });

  it("进程摘掉后 write 返回 false 并回调 onError", () => {
    const { proc } = make();
    proc.kill();
    const onError = vi.fn();
    expect(proc.write({ jsonrpc: "2.0", id: 1 }, onError)).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "acp process not running" }),
    );
  });

  it("kill 之后旧进程再吐帧也不进 onFrame（残留帧不能改新状态）", async () => {
    const { proc, child, frames } = make();
    child.stdout.write('{"id":1,"result":"before"}\n');
    await flush();
    expect(frames).toHaveLength(1);

    proc.kill();
    expect(proc.alive).toBe(false);
    child.stdout.write('{"id":2,"result":"after"}\n');
    await flush();
    expect(frames).toHaveLength(1);
  });

  it("exit 事件带 code/signal 回调，waitForExit 能等到", async () => {
    const { proc, child, exits } = make();
    const waiting = proc.waitForExit(1000);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await waiting;
    expect(exits).toEqual([{ code: 0, signal: null }]);
  });

  it("waitForExit 超时也会返回（进程卡死时探针不跟着卡）", async () => {
    const { proc } = make();
    const started = Date.now();
    await proc.waitForExit(50);
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
  });

  it("spawn 只能调用一次", () => {
    const { proc } = make();
    expect(() => proc.spawn()).toThrow(/只能调用一次/);
  });

  it("dispose 关三路 stdio + unref，可重复调用", () => {
    const { proc, child } = make();
    proc.dispose();
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(() => proc.dispose()).not.toThrow();
  });

  it("进程 error 统一成 Error 回调", () => {
    const { child, errors } = make();
    child.emit("error", "boom");
    expect(errors[0]).toBeInstanceOf(Error);
    expect(errors[0].message).toBe("boom");
  });

  it("stdin 出错（EPIPE）回调 onStdinError，不变成未捕获异常", async () => {
    const stdinErrors: Error[] = [];
    const { child } = make({ onStdinError: (error) => stdinErrors.push(error) });
    child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await flush();
    expect(stdinErrors).toHaveLength(1);
    expect(stdinErrors[0].message).toBe("write EPIPE");
  });

  it("stdin 不可写时 write 返回 false 并回调 onError（不抛）", () => {
    const { proc, child } = make();
    Object.defineProperty(child.stdin, "writable", { value: false });
    const onError = vi.fn();
    expect(() => proc.write({ jsonrpc: "2.0", id: 1 }, onError)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "stdin 不可写" }));
  });
});
