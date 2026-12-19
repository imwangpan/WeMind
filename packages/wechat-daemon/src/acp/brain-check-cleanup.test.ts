import { EventEmitter } from "node:events";
import fs from "node:fs";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

const { spawnAgent } = vi.hoisted(() => ({ spawnAgent: vi.fn() }));
vi.mock("../shared/process/spawn-agent.js", () => ({ spawnAgent }));

import { checkAgent } from "./brain-check.js";
import { resolveAgent } from "../agents/brain-agents.js";

class FakeAcpProcess extends EventEmitter {
  pid = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  unref = vi.fn();
  kill = vi.fn(() => {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0);
    return true;
  });

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (!line) continue;
        const frame = JSON.parse(line) as { id?: number; method?: string };
        if (frame.id === undefined) continue;
        const result =
          frame.method === "initialize"
            ? { protocolVersion: 1, agentCapabilities: {} }
            : { sessionId: "fake-session" };
        this.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
      }
    });
  }
}

function fakeAgent() {
  const base = resolveAgent({ agent: "kiro" });
  return {
    ...base,
    name: "fake",
    bin: process.execPath,
    args: [],
    shell: false,
    available: true,
    binPath: process.execPath,
    requiresBins: [],
  };
}

describe("checkAgent 进程清理", () => {
  it("自检结束后杀掉子进程、关闭管道并 unref，避免 CLI 常驻", async () => {
    const proc = new FakeAcpProcess();
    spawnAgent.mockReturnValueOnce(proc);

    const result = await checkAgent(fakeAgent(), 5000);

    expect(result.ok).toBe(true);
    expect(proc.killed).toBe(true);
    expect(proc.stdin.destroyed).toBe(true);
    expect(proc.stdout.destroyed).toBe(true);
    expect(proc.stderr.destroyed).toBe(true);
    expect(proc.unref).toHaveBeenCalledOnce();
  });

  it("自检结束后删掉临时目录", async () => {
    const proc = new FakeAcpProcess();
    spawnAgent.mockReturnValueOnce(proc);
    const mkdtemp = vi.spyOn(fs, "mkdtempSync");
    try {
      const result = await checkAgent(fakeAgent(), 5000);
      expect(result.ok).toBe(true);
      const home = String(mkdtemp.mock.results[0]?.value ?? "");
      expect(home).toContain("wemind-brain-check-");
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      mkdtemp.mockRestore();
    }
  });

  it("首次删除失败时短重试，目录最终被删掉", async () => {
    const proc = new FakeAcpProcess();
    spawnAgent.mockReturnValueOnce(proc);
    const mkdtemp = vi.spyOn(fs, "mkdtempSync");
    const rm = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw new Error("EBUSY: simulated");
    });
    try {
      const result = await checkAgent(fakeAgent(), 5000);
      expect(result.ok).toBe(true);
      expect(rm).toHaveBeenCalledTimes(2);
      const home = String(mkdtemp.mock.results[0]?.value ?? "");
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      rm.mockRestore();
      mkdtemp.mockRestore();
    }
  });

  it("重试后仍删不掉时记 WARN，不静默", async () => {
    const proc = new FakeAcpProcess();
    spawnAgent.mockReturnValueOnce(proc);
    const mkdtemp = vi.spyOn(fs, "mkdtempSync");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rm = vi.spyOn(fs, "rmSync").mockImplementation(() => {
      throw new Error("EPERM: simulated");
    });
    let home = "";
    try {
      const result = await checkAgent(fakeAgent(), 5000);
      expect(result.ok).toBe(true);
      home = String(mkdtemp.mock.results[0]?.value ?? "");
      const logged = warn.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(logged).toContain("brain-check 临时目录清理失败");
      expect(logged).toContain(home);
    } finally {
      rm.mockRestore();
      mkdtemp.mockRestore();
      warn.mockRestore();
      if (home) fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
