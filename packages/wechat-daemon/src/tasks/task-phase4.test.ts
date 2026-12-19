import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { acquire, release, drop, killAll } = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(),
  drop: vi.fn(),
  killAll: vi.fn(),
}));
vi.mock("../history/recorder.js", () => ({
  beginTurn: () => ({ event: () => {}, finalize: () => {} }),
}));
vi.mock("./worker-pool.js", () => ({
  acquire: (...a: unknown[]) => acquire(...a),
  release: (...a: unknown[]) => release(...a),
  drop: (...a: unknown[]) => drop(...a),
  killAll: () => killAll(),
  poolSummary: () => [],
}));

const { setAgent: setSlotAgent, resetSlotsForTest } = await import("../agents/agent-slot.js");
const { dispatchTask, injectTask, stopTask, listTasks, configureTaskRuntime, resetTasksForTest } =
  await import("./task-manager.js");
const { HistoryStore, historyDbPath } = await import("../history/store.js");
const { createHistoryPort } = await import("../daemon/turn/history-port.js");
const { DeliveryService } = await import("../daemon/turn/delivery.js");
const { ActiveTurnRegistry } = await import("../daemon/turn/active-registry.js");

function deferred<T = string>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeConn(name = "kiro") {
  return {
    id: `fake-${name}-${Math.random().toString(36).slice(2, 6)}`,
    agent: { name },
    sessions: [] as string[],
    cwd: undefined as string | undefined,
    alive: true,
    ask: vi.fn(),
    usage: undefined,
    usageOf: () => undefined,
    sessionIdOf: () => "sess-1",
    setCwd: (_c: string | undefined) => {},
    effectiveCwd: () => "/cwd",
    dropSession: (_k: string) => {},
    steer: vi.fn(async (): Promise<string> => "unsupported"),
    cancelTurn: () => true,
    isAlive: () => true,
    pid: () => 1234,
  };
}

function makePipeline(opts: { mdOver?: number } = {}) {
  let seq = 0;
  const budget = { count: 0 };
  const sent: string[] = [];
  const result = (kind: string, text: string) => ({
    ok: true,
    messageId: `wx-${++seq}`,
    sentText: text,
    kind,
  });
  const pipeline = {
    budgetOf: () => budget,
    sendOrdered: vi.fn(async (_to: string, _ctx: string, text: string) => {
      sent.push(text);
      return result(opts.mdOver !== undefined && text.length > opts.mdOver ? "md" : "text", text);
    }),
    sendMdOrdered: vi.fn(async (_to: string, _ctx: string, text: string) => {
      sent.push(text);
      return result("md", text);
    }),
    sendImageOrdered: vi.fn(async () => result("image", "")),
    sendFileOrdered: vi.fn(async () => result("file", "")),
    sendItemOrdered: vi.fn(async () => result("item", "")),
    sendNotice: vi.fn(async (_to: string, _ctx: string, text: string) => result("text", text)),
    holdUndelivered: vi.fn(),
  };
  return { pipeline: pipeline as never, sent, budget };
}

let tmpDir = "";
let store: InstanceType<typeof HistoryStore>;
let conns: ReturnType<typeof fakeConn>[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-phase4-"));
  resetTasksForTest(tmpDir);
  resetSlotsForTest();
  setSlotAgent("worker", {
    name: "kiro",
    bin: process.execPath,
    args: ["--acp"],
    shell: false,
  } as never);
  fs.writeFileSync(
    path.join(tmpDir, "brain.json"),
    JSON.stringify({
      agent: "kiro",
      presets: { kiro: { bin: process.execPath, args: ["--acp"] } },
    }),
  );
  store = new HistoryStore(historyDbPath(path.join(tmpDir, "hist")), 1000);
  conns = [];
  acquire.mockReset();
  release.mockReset();
  drop.mockReset();
  acquire.mockImplementation(async () => {
    const c = fakeConn();
    conns.push(c);
    return { ok: true, conn: c };
  });
  configureTaskRuntime({
    dir: tmpDir,
    push: () => {},
    stateSink: () => {},
    ack: () => {},
    destination: () => "不带前缀的消息发给大脑。",
    recipient: () => ({}),
    history: createHistoryPort(store),
    activeTurns: new ActiveTurnRegistry(),
  });
});

afterEach(() => {
  for (const t of listTasks("u1")) stopTask("u1", t.id);
  resetTasksForTest();
  resetSlotsForTest();
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Phase 4 历史缺口：worker", () => {
  it("保存引用/附件元数据，并登记入站与出站引用（G1/G2/G3/G4）", async () => {
    const { pipeline } = makePipeline();
    configureTaskRuntime({
      delivery: new DeliveryService({ pipeline, refs: store, now: () => 5000 }),
    });
    const turn = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(turn.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "修一下", {
      meta: {
        messageId: "m-in-1",
        fromRole: "external",
        expectsReply: false,
        createdAt: 1000,
        quote: { messageId: "svr-1", body: "被引用的原话" },
        attachments: [{ kind: "file", item: { file_name: "报告.PDF", len: "1234" } }] as never,
      },
    });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    expect(String(conns[0]!.ask.mock.calls[0]![0])).toContain("[引用消息] 被引用的原话");

    turn.resolve("修好了");
    await vi.waitFor(() =>
      expect(store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")).toHaveLength(1),
    );
    const row = store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")[0];
    expect(row.kind).toBe("task");
    expect(JSON.parse(row.quote)).toEqual({ messageId: "svr-1", body: "被引用的原话" });
    expect(row.inbound_msgs).toBe(1);
    expect(row.sent_text).toContain("修好了");
    expect(row.out_media).toBe(0);

    const inRef = store.findMessageById("m-in-1", "u1");
    expect(inRef).toMatchObject({
      direction: "in",
      turnId: row.id,
      body: expect.stringContaining("修一下"),
    });
    expect(inRef?.quote).toEqual({ messageId: "svr-1", body: "被引用的原话" });
    expect(inRef?.media).toEqual([
      { kind: "file", messageId: "m-in-1", name: "报告.PDF", bytes: 1234, mime: "application/pdf" },
    ]);

    const outRefs = store.query<any>(
      "SELECT * FROM chat_message_refs WHERE direction = 'out' AND turn_id = ?",
      row.id,
    );
    expect(outRefs).toHaveLength(1);
    expect(outRefs[0]).toMatchObject({ body: row.sent_text, user_id: "u1" });
  });

  it("steer 入站引用落在同一回合并递增 inbound_msgs（G5）", async () => {
    const { pipeline } = makePipeline();
    configureTaskRuntime({ delivery: new DeliveryService({ pipeline, refs: store }) });
    const turn = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(turn.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "先干活", {
      meta: { messageId: "m-first", fromRole: "external", expectsReply: false, createdAt: 1000 },
    });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    const c = conns[0]!;
    c.steer.mockResolvedValueOnce("injected");
    await injectTask("u1", "顺便看下这个", 1, undefined, {
      meta: {
        messageId: "m-steer",
        fromRole: "external",
        expectsReply: false,
        createdAt: 2000,
        quote: { messageId: "s-1", body: "引用说明" },
      },
    });
    turn.resolve("完成");
    await vi.waitFor(() =>
      expect(store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")).toHaveLength(1),
    );
    const row = store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")[0];
    expect(row.inbound_msgs).toBe(2);
    const steerRef = store.findMessageById("m-steer", "u1");
    expect(steerRef).toMatchObject({ direction: "in", turnId: row.id, body: "顺便看下这个" });
    expect(steerRef?.quote).toEqual({ messageId: "s-1", body: "引用说明" });
  });

  it("任务结果走长文 .md 时 sent_text 保留全文、out_media 记 1、out ref 记 markdown 元数据（G4）", async () => {
    const { pipeline, sent } = makePipeline({ mdOver: 100 });
    configureTaskRuntime({
      delivery: new DeliveryService({ pipeline, refs: store, now: () => 7000 }),
    });
    const turn = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(turn.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    const long = "长".repeat(200);
    dispatchTask("u1", "写长文", {
      meta: { messageId: "m-long", fromRole: "external", expectsReply: false, createdAt: 1000 },
    });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    turn.resolve(long);
    await vi.waitFor(() =>
      expect(store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")).toHaveLength(1),
    );
    const row = store.query<any>("SELECT * FROM chat_turns WHERE status = 'ok'")[0];
    expect(row.sent_text).toContain(long);
    expect(sent).toEqual([row.sent_text]);
    expect(row.out_media).toBe(1);
    const outRef = store.query<any>(
      "SELECT * FROM chat_message_refs WHERE direction = 'out' AND turn_id = ?",
      row.id,
    )[0];
    expect(JSON.parse(outRef.media)).toEqual({
      kind: "markdown",
      size: Buffer.byteLength(row.sent_text, "utf8"),
    });
  });
});
