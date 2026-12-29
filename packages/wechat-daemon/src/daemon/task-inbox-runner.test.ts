import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { scanTaskInbox, type TaskInboxOps } from "./task-inbox-runner.js";
import { taskInboxDir } from "../tasks/task-inbox.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-inbox-"));
  dirs.push(dir);
  fs.mkdirSync(taskInboxDir(dir), { recursive: true });
  const calls: string[] = [];
  const acks: Array<{ id?: string; text: string }> = [];
  const ops: TaskInboxOps = {
    dispatch: (_owner, text, opts) => {
      calls.push(`dispatch:${text}:${opts.agentKey ?? ""}:${opts.cwd ?? ""}:${opts.ackId ?? ""}`);
      return "ok";
    },
    inject: (_owner, text, id, ackId) => {
      calls.push(`inject:${text}:${id ?? ""}:${ackId ?? ""}`);
      return "ok";
    },
    stop: (_owner, id, ackId) => {
      calls.push(`stop:${id ?? ""}:${ackId ?? ""}`);
      return "ok";
    },
    resumeAll: (_owner, ackId) => {
      calls.push(`resumeAll:${ackId ?? ""}`);
      return "ok";
    },
    restore: (_owner, id, query, ackId) => {
      calls.push(`restore:${id ?? ""}:${query ?? ""}:${ackId ?? ""}`);
      return "ok";
    },
    handoff: (_owner, input, ackId) => {
      calls.push(`handoff:${input.sessionId}:${input.agent ?? ""}:${ackId ?? ""}`);
      return "ok";
    },
    computerContinue: (_owner, id, ackId) => {
      calls.push(`computerContinue:${id}:${ackId ?? ""}`);
      return "ok";
    },
    writeAck: (id, text) => acks.push({ id, text }),
    log: () => {},
  };
  return { dir, ops, calls, acks };
}

function writeCmd(dir: string, file: string, cmd: Record<string, unknown>) {
  fs.writeFileSync(path.join(taskInboxDir(dir), file), JSON.stringify(cmd), "utf-8");
}

function remaining(dir: string): string[] {
  return fs.readdirSync(taskInboxDir(dir));
}

describe("scanTaskInbox：命令分发编排", () => {
  it("按文件名升序处理 dispatch / reply / stop，并先删文件", async () => {
    const h = setup();
    writeCmd(h.dir, "002-reply.json", { kind: "reply", id: 5, text: "继续", ack: "a2" });
    writeCmd(h.dir, "001-dispatch.json", {
      kind: "dispatch",
      text: "写周报",
      agent: "pi",
      cwd: "D:/work",
      ack: "a1",
    });
    writeCmd(h.dir, "003-stop.json", { kind: "stop", id: "all", ack: "a3" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["dispatch:写周报:pi:D:/work:a1", "inject:继续:5:a2", "stop:all:a3"]);
    expect(remaining(h.dir)).toEqual([]);
  });

  it("restore 是慢操作：不阻塞后面的命令，结果由恢复任务自己写回", async () => {
    const h = setup();
    let finish!: (v: string) => void;
    const pending = new Promise<string>((r) => {
      finish = r;
    });
    const original = h.ops.restore;
    h.ops.restore = (owner, id, query, ackId) => {
      original(owner, id, query, ackId);
      return pending;
    };
    writeCmd(h.dir, "001-restore.json", { kind: "restore", id: 12, ack: "a1" });
    writeCmd(h.dir, "002-reply.json", { kind: "reply", id: 5, text: "继续", ack: "a2" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["restore:12::a1", "inject:继续:5:a2"]);
    finish("✅ 已恢复 #12");
    await Promise.resolve();
  });

  it("resumeAll 交给 daemon 侧的「全部继续」实现，回执编号透传", async () => {
    const h = setup();
    writeCmd(h.dir, "001-resume-all.json", { kind: "resumeAll", ack: "a9" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["resumeAll:a9"]);
    expect(remaining(h.dir)).toEqual([]);
  });

  it("编号 0/非数字按「无编号」处理；stop 数字编号保留", async () => {
    const h = setup();
    writeCmd(h.dir, "001-reply.json", { kind: "reply", id: 0, text: "x" });
    writeCmd(h.dir, "002-stop.json", { kind: "stop", id: "3" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["inject:x::", "stop:3:"]);
  });

  it("坏 JSON 直接删掉，不影响后面的命令", async () => {
    const h = setup();
    fs.writeFileSync(path.join(taskInboxDir(h.dir), "001-bad.json"), "{not json", "utf-8");
    writeCmd(h.dir, "002-reply.json", { kind: "reply", text: "好" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["inject:好::"]);
    expect(remaining(h.dir)).toEqual([]);
  });

  it("未知 kind → 写回 ❌ ack", async () => {
    const h = setup();
    writeCmd(h.dir, "001-unknown.json", { kind: "wat", ack: "a1" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual([]);
    expect(h.acks).toEqual([{ id: "a1", text: "❌ 不认识的任务命令：wat" }]);
  });

  it("单条执行抛错 → 写回 ❌ ack，后面的命令继续处理", async () => {
    const h = setup();
    h.ops.dispatch = () => {
      throw new Error("起进程失败");
    };
    writeCmd(h.dir, "001-dispatch.json", { kind: "dispatch", text: "坏", ack: "a1" });
    writeCmd(h.dir, "002-reply.json", { kind: "reply", text: "好", ack: "a2" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["inject:好::a2"]);
    expect(h.acks).toEqual([{ id: "a1", text: "❌ 命令执行出错：Error: 起进程失败" }]);
  });

  it("restore 同步抛错也兜底写 ack，不中断后面的命令", async () => {
    const h = setup();
    h.ops.restore = () => {
      throw new Error("坏了");
    };
    writeCmd(h.dir, "001-restore.json", { kind: "restore", id: 12, ack: "a1" });
    writeCmd(h.dir, "002-reply.json", { kind: "reply", id: 5, text: "好", ack: "a2" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["inject:好:5:a2"]);
    expect(h.acks).toContainEqual({ id: "a1", text: "❌ 恢复请求执行出错：Error: 坏了" });
  });

  it("过期命令不执行，写回过期回执；后面的命令继续处理", async () => {
    const h = setup();
    const stale = Date.now() - 1000;
    writeCmd(h.dir, "001-expired-dispatch.json", {
      kind: "dispatch",
      text: "旧任务",
      ack: "a1",
      expiresAt: stale,
    });
    writeCmd(h.dir, "002-expired-reply.json", {
      kind: "reply",
      id: 5,
      text: "旧追问",
      ack: "a2",
      expiresAt: stale,
    });
    writeCmd(h.dir, "003-fresh.json", { kind: "dispatch", text: "新任务", ack: "a3" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["dispatch:新任务:::a3"]);
    expect(h.acks).toEqual([
      { id: "a1", text: "❌ 这条命令已过期（CLI 已经不等了）" },
      { id: "a2", text: "❌ 这条命令已过期（CLI 已经不等了）" },
    ]);
    expect(remaining(h.dir)).toEqual([]);
  });

  it("handoff 与 computerContinue 命令按字段分发", async () => {
    const h = setup();
    writeCmd(h.dir, "001-handoff.json", {
      kind: "handoff",
      sessionId: " sess-1 ",
      agent: "codex",
      cwd: "D:/work",
      summary: "做一半",
      ack: "a1",
    });
    writeCmd(h.dir, "002-computer-continue.json", { kind: "computerContinue", id: 7, ack: "a2" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    expect(h.calls).toEqual(["handoff:sess-1:codex:a1", "computerContinue:7:a2"]);
    expect(remaining(h.dir)).toEqual([]);
  });

  it("computerContinue 会等异步结果，异常时写回 ❌ ack", async () => {
    const h = setup();
    const logs: string[] = [];
    h.ops.log = (...args) => logs.push(args.map(String).join(" "));
    h.ops.computerContinue = async () => "✅ 已转电脑继续 #7";
    writeCmd(h.dir, "001-computer-continue.json", { kind: "computerContinue", id: 7, ack: "a1" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    await new Promise((r) => setTimeout(r, 0));
    expect(logs.join("\n")).toContain("✅ 已转电脑继续 #7");
    expect(logs.join("\n")).not.toContain("[object Promise]");

    h.ops.computerContinue = async () => {
      throw new Error("坏了");
    };
    writeCmd(h.dir, "002-computer-continue.json", { kind: "computerContinue", id: 8, ack: "a2" });
    await scanTaskInbox(h.dir, "owner", h.ops);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.acks).toContainEqual({ id: "a2", text: "❌ 转电脑继续请求执行出错：Error: 坏了" });
  });

  it("收件箱目录不存在 → 静默跳过", async () => {
    const h = setup();
    fs.rmSync(taskInboxDir(h.dir), { recursive: true, force: true });
    await expect(scanTaskInbox(h.dir, "owner", h.ops)).resolves.toBeUndefined();
  });
});
