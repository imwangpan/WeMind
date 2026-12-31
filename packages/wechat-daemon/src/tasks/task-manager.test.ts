import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// mock 进程池（用 vi.hoisted 让 mock 工厂可引用）：本文件只验任务表状态机与路由，不真起进程
const { acquire, release, drop, killAll } = vi.hoisted(() => ({
  acquire: vi.fn(),
  release: vi.fn(),
  drop: vi.fn(),
  killAll: vi.fn(),
}));
// 记录器会落真实库（DATA_DIR/chat-history）：状态机单测里给空壳，验接线不落盘。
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
const { openHistoryForRead, findEndedTaskById, searchEndedTasks } = vi.hoisted(() => ({
  openHistoryForRead: vi.fn(),
  findEndedTaskById: vi.fn(),
  searchEndedTasks: vi.fn(),
}));
vi.mock("../history/query.js", () => ({
  openHistoryForRead: (...a: unknown[]) => openHistoryForRead(...a),
}));
vi.mock("../history/task-restore-search.js", () => ({
  findEndedTaskById: (...a: unknown[]) => findEndedTaskById(...a),
  searchEndedTasks: (...a: unknown[]) => searchEndedTasks(...a),
}));
vi.mock("../agents/config/session-cwd.js", () => ({
  getSessionCwd: () => "/saved-cwd",
  usableSessionCwd: (saved: string | undefined, fallback: string) => saved ?? fallback,
}));

/** 假连接：ask 由用例逐次控制（deferred），其余方法记个调用。 */
function fakeConn(name = "kiro") {
  return {
    id: `fake-${name}-${Math.random().toString(36).slice(2, 6)}`,
    agent: { name },
    asks: [] as string[],
    sessions: [] as string[],
    cwd: undefined as string | undefined,
    alive: true,
    ask: vi.fn(),
    usage: undefined as { used: number; size: number; at: number } | undefined,
    usageOf(_key: string) {
      return this.usage;
    },
    sessionIdOf(_key: string): string | undefined {
      return undefined;
    },
    setCwd(c: string | undefined) {
      this.cwd = c;
    },
    effectiveCwd: () => "/cwd",
    dropSession(k: string) {
      this.sessions.push(k);
    },
    detachSession(k: string) {
      this.sessions.push(k);
    },
    restoreSession: vi.fn(async (_key: string, sessionId: string) => sessionId),
    cancelled: [] as string[],
    steer: vi.fn(async (_text: string, _key: string): Promise<string> => "unsupported"),
    cancelTurn(k: string) {
      this.cancelled.push(k);
      return true;
    },
    isAlive: () => true,
    pid: () => 1234,
  };
}

const {
  setAgent: setSlotAgent,
  resetSlotsForTest,
  getAgent,
} = await import("../agents/agent-slot.js");
const {
  dispatchTask,
  beginTask,
  pendingTasks,
  taskDigest,
  injectTask,
  stopTask,
  findRecipientTask,
  hasActiveTask,
  awaitingTasks,
  interruptedTasks,
  listTasks,
  renderTaskList,
  renderTaskResult,
  taskHints,
  resumeAllInterrupted,
  restoreTask,
  recapForResume,
  collabHint,
  initTasks,
  resetTasksForTest,
  providerIssue,
  configureTaskRuntime,
  stripWorkerContextEcho,
} = await import("./task-manager.js");
import type { TaskRecipient, TaskStateSnapshot } from "./task-manager.js";
import { TurnStoppedError } from "../acp/protocol/acp-connection.js";
import { renderTaskOverview } from "./task-table.js";

const AG = (name: string) => ({ name, bin: "node", args: ["acp"], shell: false }) as never;

function deferred<T = string>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const has = (arr: string[], sub: string) => arr.some((p) => p.includes(sub));

let pushed: string[] = [];
let states: TaskStateSnapshot[] = [];
let acks: Array<{ id: string; text: string }> = [];
/** 每次 dispatch 都换一条新连接（除非用例自己设置 acquire 的返回值）。 */
let conns: ReturnType<typeof fakeConn>[] = [];
let idleConns: ReturnType<typeof fakeConn>[] = [];
let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-tasks-"));
  resetTasksForTest(tmpDir);
  resetSlotsForTest();
  setSlotAgent("worker", AG("kiro"));
  // 显式 `agentKey`（`任务 <agent 名>：`）走的是真实 agent 解析 + 可用性预检：把用到的 agent 指向本机 node（不 spawn，池是 mock 的）
  fs.writeFileSync(
    path.join(tmpDir, "brain.json"),
    JSON.stringify({
      agent: "kiro",
      presets: {
        kiro: { bin: process.execPath, args: ["--acp"] },
        opencode: { bin: process.execPath, args: ["--acp"] },
        qoder: { bin: process.execPath, args: ["--acp"] },
      },
    }),
  );
  pushed = [];
  states = [];
  acks = [];
  conns = [];
  idleConns = [];
  configureTaskRuntime({ push: (_to, t) => pushed.push(t) });
  configureTaskRuntime({ stateSink: (s) => states.push(s) });
  configureTaskRuntime({ ack: (id, text) => acks.push({ id, text }) });
  acquire.mockReset();
  release.mockReset();
  drop.mockReset();
  openHistoryForRead.mockReset();
  findEndedTaskById.mockReset();
  searchEndedTasks.mockReset();
  // 模拟进程池：release 后进入空闲，下一次 acquire 优先复用（R1：waiting 时释放连接）。
  release.mockImplementation((c: ReturnType<typeof fakeConn>) => {
    idleConns.push(c);
  });
  acquire.mockImplementation(async () => {
    const reused = idleConns.shift();
    if (reused) return { ok: true, conn: reused };
    const c = fakeConn();
    conns.push(c);
    return { ok: true, conn: c };
  });
});

afterEach(() => {
  for (const t of listTasks("u1")) stopTask("u1", t.id);
  resetTasksForTest();
  resetSlotsForTest();
  configureTaskRuntime({ stateSink: () => {} });
  configureTaskRuntime({ push: () => {} });
  configureTaskRuntime({ ack: () => {} });
  configureTaskRuntime({ destination: () => "不带前缀的消息发给大脑。" });
  configureTaskRuntime({ recipient: () => ({}) });
  delete process.env.WEMIND_WORKER_CAP_MS; // 报警阈值测试会改它，别漏到下一条用例
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("推送末尾的「无前缀消息归谁」", () => {
  it("默认说给大脑；设了收件人就照实说，不再写死", async () => {
    const seen: Array<[string, number]> = [];
    configureTaskRuntime({
      destination: (to, id) => {
        seen.push([to, id]);
        return "不带前缀的消息现在发给 #7（默认收件人）。";
      },
    });
    const r = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(r.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做Y");
    await vi.waitFor(() => expect(conns.length).toBe(1));
    r.resolve("结果");
    await vi.waitFor(() => expect(has(pushed, "结果")).toBe(true));
    expect(has(pushed, "不带前缀的消息现在发给 #7")).toBe(true);
    expect(has(pushed, "不带前缀的消息默认交给大脑")).toBe(false);
    // 提示要拿到这条推送的任务编号，才知道「本任务是不是收件人」
    expect(seen).toContainEqual(["u1", 1]);
  });
});

describe("推送末尾的「怎么回它」按收件人改写", () => {
  const task = { id: 1, userId: "u1" } as never;
  const hints = (route: TaskRecipient, kind: "result" | "interrupted" = "result"): string => {
    configureTaskRuntime({ recipient: () => route });
    return taskHints(task, kind);
  };

  it("没有收件人：保持编号写法", async () => {
    expect(hints({})).toBe(
      "回这条任务发「#1 正文」，想连续发消息先发「#1」设为收件人，结束发「结束任务 1」。",
    );
  });

  it("本任务是默认收件人：直接发正文，不再写档位", async () => {
    expect(hints({ sticky: 1 })).toBe("回这条任务直接发正文就行，结束发「结束任务 1」。");
  });

  it("本任务是临时收件人、没有默认档：写清超时", async () => {
    expect(hints({ temp: 1 })).toBe(
      "回这条任务直接发正文就行（#1 现在是收件人，闲置 180 秒会超时），结束发「结束任务 1」。",
    );
  });

  it("本任务是临时收件人、默认档是别的任务：写清超时和回落", async () => {
    expect(hints({ temp: 1, sticky: 7 })).toBe(
      "回这条任务直接发正文就行（#1 现在是收件人，闲置 180 秒会超时，到期后回落到 #7（默认收件人）），结束发「结束任务 1」。",
    );
  });

  it("临时档和默认档都是本任务：到期仍是它，不再写档位", async () => {
    expect(hints({ temp: 1, sticky: 1 })).toBe("回这条任务直接发正文就行，结束发「结束任务 1」。");
  });

  it("临时档是别的任务：即使默认档是本任务，也不能让人直接发正文", async () => {
    expect(hints({ temp: 7, sticky: 1 })).toBe(
      "回这条任务发「#1 正文」，想连续发消息先发「#1」设为收件人，结束发「结束任务 1」。",
    );
  });

  it("中断提示按同一状态改写", async () => {
    expect(hints({ temp: 1 }, "interrupted")).toBe(
      "续跑发「#1 继续」，补充直接发正文就行（#1 现在是收件人，闲置 180 秒会超时），结束发「结束任务 1」。",
    );
  });

  it("超时秒数按配置读", async () => {
    expect(hints({ temp: 1, ttlMs: 90_000 })).toContain("闲置 90 秒会超时");
  });
});

describe("任务用量（agent 自报的 usage_update）", () => {
  it("成功回合把连接上报的用量记到任务上，并随 tasks.json 落盘", async () => {
    const r = deferred();
    const usage = { used: 45000, size: 200000, at: 1700000000000 };
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.usage = usage;
      c.ask.mockReturnValueOnce(r.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做Y");
    await vi.waitFor(() => expect(conns.length).toBe(1));
    r.resolve("结果");
    await vi.waitFor(() => expect(has(pushed, "结果")).toBe(true));
    expect(listTasks("u1")[0]?.usage).toEqual(usage);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"));
    expect(saved.tasks[0].usage).toEqual(usage);
  });

  it("agent 不报时保留上一次的值（不掷回空）", async () => {
    const r = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(r.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做Z");
    await vi.waitFor(() => expect(conns.length).toBe(1));
    r.resolve("结果");
    await vi.waitFor(() => expect(has(pushed, "结果")).toBe(true));
    expect(listTasks("u1")[0]?.usage).toBeUndefined();
  });
});

describe("task-manager 状态机（单任务：行为与改造前一致）", () => {
  it("dispatchTask 用 onOutcome 表示已接收，不依赖回执文案", async () => {
    const r = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(r.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    let ok: boolean | undefined;
    const ack = dispatchTask("u1", "做X", {
      onOutcome: (value) => {
        ok = value;
      },
    });
    expect(ok).toBe(true);
    expect(ack).toContain("#1");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    r.resolve("已完成");
    await vi.waitFor(() => expect(has(pushed, "已完成")).toBe(true));
  });

  it("派发 → 一轮推送【任务】→ waiting → 回话续跑 → stop", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });

    const ack = dispatchTask("u1", "做X");
    expect(ack).toContain("已派发任务 #1"); // 一律带编号：收件人回执、任务列表都按编号走
    expect(ack).toContain("你可以继续和大脑对话");
    expect(ack).toContain("设为收件人");
    expect(ack).toContain("结束发「结束任务 1」");
    await vi.waitFor(() => expect(hasActiveTask("u1")).toBe(true));
    const conn = conns[0];
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalledTimes(1));
    const firstPrompt = String(conn.ask.mock.calls[0][0]);
    expect(firstPrompt).toContain("做X");
    expect(firstPrompt).toContain("你的任务编号是 #1");

    r1.resolve("方案 A 还是 B？");
    await vi.waitFor(() => expect(has(pushed, "方案 A 还是 B？")).toBe(true));
    expect(has(pushed, "🤖【任务 #1】")).toBe(true); // 来源标记
    // 每条结果都带「怎么回这条任务」的提示（无前缀的消息已改为走大脑）
    expect(has(pushed, "#1 正文")).toBe(true);
    expect(has(pushed, "不带前缀的消息发给大脑")).toBe(true);
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1)); // 推送后进入 waiting

    await injectTask("u1", "选 A"); // waiting 态回话 → 第二轮
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalledTimes(2));
    expect(conn.ask.mock.calls[1][0]).toBe("选 A");

    r2.resolve("已完成");
    await vi.waitFor(() => expect(has(pushed, "已完成")).toBe(true));

    expect(stopTask("u1")).toContain("已结束");
    expect(hasActiveTask("u1")).toBe(false);
    expect(awaitingTasks("u1").length).toBe(0);
    await vi.waitFor(() => expect(release).toHaveBeenCalled()); // 连接留着复用（不是杀掉）
    expect(drop).not.toHaveBeenCalled();
  });

  it("停止任务：只中止本轮，不杀进程、不删记录", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "长任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    const conn = conns[0];

    const r = stopTask("u1", 1, undefined, {}, "stop");
    expect(r).toContain("已停 #1");
    expect(conn.cancelled.length).toBe(1); // 发了 session/cancel
    expect(drop).not.toHaveBeenCalled(); // 没杀进程
    expect(conn.sessions).toEqual([]); // 没清会话记录（下次还能接上）
    expect(hasActiveTask("u1")).toBe(true); // 记录还在

    // 这一轮以 TurnStoppedError 收尾（中止信号当刻就判停）→ 本轮结束、进程与记录都留着，直接发消息就能接着干
    r1.reject(new TurnStoppedError("（半截）"));
    await vi.waitFor(() => expect(has(pushed, "已按你的要求停下")).toBe(true));
  });

  it("停止任务：正等你回复时没有在跑的回合，只说明不动记录", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做Y");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    r1.resolve("结果");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));

    const r = stopTask("u1", 1, undefined, {}, "stop");
    expect(r).toContain("没有在跑的回合");
    expect(awaitingTasks("u1").length).toBe(1); // 记录留着
  });

  it("结束任务：杀掉进程并删掉记录（老行为不变）", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做Z");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());

    const r = stopTask("u1", 1, undefined, {}, "end");
    expect(r).toContain("已结束");
    expect(hasActiveTask("u1")).toBe(false);
    expect(drop).toHaveBeenCalled();
  });

  it("中断 → 推送中断提示（含「继续」字样）", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "重任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    r1.reject(new Error("session/prompt idle timeout (idle=999ms total=999ms)"));
    await vi.waitFor(() => expect(has(pushed, "继续")).toBe(true));
    expect(has(pushed, "中断")).toBe(true);
    expect(has(pushed, "超时/卡住")).toBe(true);
    expect(has(pushed, "#1 继续")).toBe(true); // 续跑写法直接给到编号（无前缀的普通消息不再自动喂任务）
    // 这一轮没跑完 → 标「已中断」，不能落回「等你回复」假装还在等（2026-12-08 定调）
    await vi.waitFor(() => expect(interruptedTasks("u1").length).toBe(1));
    expect(awaitingTasks("u1").length).toBe(0);
  });

  it("跑满单轮阈值：先推一条「还在跑」+ 任务列表亮 ⏰，不杀进程", async () => {
    const r = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r.promise);
      return { ok: true, conn: c };
    });
    // 阈值现读环境变量：设成 4s，跟 typing 定时器（5s）同一拍，不必真等 90 分钟。
    process.env.WEMIND_WORKER_CAP_MS = "4000";
    dispatchTask("u1", "长任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    await vi.waitFor(() => expect(has(pushed, "⏰ #1")).toBe(true), {
      timeout: 12_000,
    });
    // 文案必须说清「一直在跑，不是卡住」——两种状态用户最容易混。
    expect(has(pushed, "不是卡住")).toBe(true);
    expect(has(pushed, "停止 1")).toBe(true);
    expect(listTasks("u1")[0]?.status).toBe("running"); // 没有被杀、没有转中断
    expect(renderTaskList("u1")).toContain("⏰");
    r.resolve("做完了");
    await vi.waitFor(() => expect(listTasks("u1")[0]?.status).toBe("waiting"));
  });

  it("provider 报错（余额不足）→ 转「待继续」；回「继续」能续跑", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    r1.reject(
      new Error(
        '{"code":-32603,"message":"Internal error: turn failed: Insufficient Balance (request_id: x)"}',
      ),
    );
    await vi.waitFor(() => expect(has(pushed, "额度/余额不足")).toBe(true));
    expect(has(pushed, "重试也不会好")).toBe(true);
    expect(has(pushed, "#1 继续")).toBe(true); // 续跑提示带编号
    // 关键：不留在 waiting（这轮没跑完，别显示成还能接着干），而是「待继续」
    await vi.waitFor(() => expect(interruptedTasks("u1").map((t) => t.id)).toEqual([1]));
    expect(awaitingTasks("u1").length).toBe(0);
    // 任务列表的「最近结果」也要是这条中断说明（别留着上一轮的旧输出，让人以为它跑完了）
    expect(renderTaskList("u1")).toContain("额度/余额不足");
    expect(renderTaskList("u1")).toContain("待继续");

    // 显式「继续」→ 走续跑路径（strictResume），重新拉连接、带上「没跑完就中断了」的前缀
    const r = await injectTask("u1", "继续");
    expect(r).toContain("正在按 #1 号任务续跑");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(String(conns[0].ask.mock.calls[1][0])).toContain("上一轮没跑完就中断了");
    expect(conns[0].ask.mock.calls[1][3]).toMatchObject({ strictResume: true });
    await vi.waitFor(() => expect(hasActiveTask("u1")).toBe(true));
  });

  it("providerIssue：认清账号类错误，限流与普通错误不认（宁可不误判）", async () => {
    expect(providerIssue("Insufficient Balance (request_id: x)")).toBe("额度/余额不足");
    expect(providerIssue("requires more credits, or use a smaller max_tokens")).toBe(
      "额度/余额不足",
    );
    expect(providerIssue('no API key for provider route "deepseek-official"')).toBe(
      "密钥/鉴权有问题",
    );
    expect(providerIssue("402 Payment Required")).toBe("计费问题");
    expect(providerIssue("model_not_found: deepseek-xyz")).toBe("模型不可用");
    expect(providerIssue("429 Too Many Requests / rate limit")).toBeNull();
    expect(providerIssue("session/prompt idle timeout (idle=999ms)")).toBeNull();
    expect(providerIssue("fetch failed")).toBeNull();

    // 各家 provider 的真实措辞（2026-10-29 评审补的样本）
    expect(providerIssue("Your credit balance is too low to access the API")).toBe("额度/余额不足");
    expect(providerIssue("Authentication required.")).toBe("密钥/鉴权有问题"); // Qoder 实测原文（见 docs/接入-Qoder.md）
    expect(providerIssue("models/gemini-2.0-flash is not found for API version v1beta")).toBe(
      "模型不可用",
    );
    expect(providerIssue("The model `gpt-5.5` does not exist")).toBe("模型不可用");
    expect(providerIssue('{"error":{"code":402,"message":"Insufficient balance"}}')).toBe(
      "额度/余额不足",
    );
    expect(providerIssue('{"code":402,"message":"upstream rejected"}')).toBe("计费问题"); // 只认 JSON 里的 code，裸数字不行
    expect(providerIssue("write failed: E:\\tmp\\402-report.txt")).toBeNull(); // 裸 402 可能是路径/行号，不能当计费
    // 限流优先：Google 按分钟 429 与 Anthropic 过载都带「quota/credits」味道的字样，仍必须不归类
    expect(
      providerIssue(
        "Quota exceeded for quota metric 'GenerateContentRequestsPerMinutePerProjectPerUser' and limit 'Generate requests per minute' of service 'generativelanguage.googleapis.com'",
      ),
    ).toBeNull();
    expect(providerIssue("429 RESOURCE_EXHAUSTED: quota exceeded for this project")).toBeNull();
    expect(providerIssue("Overloaded")).toBeNull();
    // OpenAI 的余额耗尽虽然也是 HTTP 429，但文案是计费语义 → 仍要归类
    expect(
      providerIssue(
        "429 You exceeded your current quota, please check your plan and billing details",
      ),
    ).toBe("额度/余额不足");
  });

  it("running 期间多次回话全部保留（按序累积，下一轮一并处理）", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    expect(awaitingTasks("u1").length).toBe(0); // running 中不算 waiting
    await injectTask("u1", "顺便做Y");
    await injectTask("u1", "还有Z");
    expect(has(pushed, "已记下")).toBe(true);

    r1.resolve("第一轮完成");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(conns[0].ask.mock.calls[1][0]).toBe("顺便做Y\n还有Z"); // 一条不丢
    r2.resolve("done");
    await vi.waitFor(() => expect(has(pushed, "done")).toBe(true));
  });

  it("running 时 agent 支持 steering：新消息直接插进当前回合，不入队", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.steer.mockResolvedValue("injected");
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    const deliveries: string[] = [];
    const reply = await injectTask("u1", "中途补充", 1, undefined, {
      onDelivery: (d) => deliveries.push(d),
    });
    expect(reply).toBe("");
    expect(deliveries).toEqual(["steered"]);
    expect(conns[0].steer).toHaveBeenCalledWith("中途补充", "task-1@u1");
    expect(findRecipientTask("u1", 1)?.pendingInjects ?? []).toHaveLength(0);
    expect(conns[0].ask).toHaveBeenCalledTimes(1);
    expect(has(pushed, "已记下")).toBe(false);
    r1.resolve("完成");
    await vi.waitFor(() => expect(has(pushed, "完成")).toBe(true));
  });

  it("steering 未注入（如回合刚好结束）：照旧入队，消息不丢", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.steer.mockResolvedValue("promptRequired");
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    const deliveries: string[] = [];
    const reply = await injectTask("u1", "补一句", 1, undefined, {
      onDelivery: (d) => deliveries.push(d),
    });
    expect(reply).toBe("");
    expect(deliveries).toEqual(["queued"]);
    expect(has(pushed, "已记下")).toBe(true);
    expect(findRecipientTask("u1", 1)?.pendingInjects).toHaveLength(1);
    r1.resolve("第一轮完成");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(conns[0].ask.mock.calls[1][0]).toBe("补一句");
    r2.resolve("done");
    await vi.waitFor(() => expect(has(pushed, "done")).toBe(true));
  });

  it("带图片的消息不走 steering：仍按队列送达，避免附件被吞", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.steer.mockResolvedValue("injected");
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    const deliveries: string[] = [];
    await injectTask("u1", "看这张图", 1, undefined, {
      images: [{ data: "AAA", mimeType: "image/png" }],
      onDelivery: (d) => deliveries.push(d),
    });
    expect(conns[0].steer).not.toHaveBeenCalled();
    expect(deliveries).toEqual(["queued"]);
    expect(findRecipientTask("u1", 1)?.pendingInjects).toHaveLength(1);
    r1.resolve("第一轮完成");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    r2.resolve("done");
    await vi.waitFor(() => expect(has(pushed, "done")).toBe(true));
  });

  it("cwd 透传给连接；状态写入磁盘回调 走 running→waiting→idle，且记录带 tasks 数组", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X", { cwd: "D:\\proj" });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    expect(conns[0].cwd).toBe("D:\\proj"); // cwd 透传
    await vi.waitFor(() => expect(states.some((s) => s.status === "running")).toBe(true));
    r1.resolve("问你选 A 还是 B");
    await vi.waitFor(() => expect(states.some((s) => s.status === "waiting")).toBe(true));
    const snap = states[states.length - 1];
    expect(snap.tasks.length).toBe(1);
    expect(snap.tasks[0]).toMatchObject({
      id: 1,
      agent: "kiro",
      status: "waiting",
      turns: 1,
    });
    expect(stopTask("u1")).toContain("已结束");
    await vi.waitFor(() => expect(states[states.length - 1].status).toBe("idle"));
  });
});

describe("多任务与编号", () => {
  it("可并行派发多条：编号递增、答复带编号、按编号发话互不串台", async () => {
    const a1 = deferred();
    const a2 = deferred();
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(a1.promise);
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(a2.promise);
        return { ok: true, conn: c };
      });

    const ack1 = dispatchTask("u1", "任务甲", { agentKey: "kiro" });
    expect(ack1).toContain("#1");
    const ack2 = dispatchTask("u1", "任务乙", { agentKey: "opencode" });
    expect(ack2).toContain("#2");
    await vi.waitFor(() => expect(conns.length).toBe(2));
    expect(listTasks("u1").map((t) => t.id)).toEqual([1, 2]);
    expect(listTasks("u1").map((t) => t.agent)).toEqual(["kiro", "opencode"]);

    a1.resolve("甲第一轮");
    a2.resolve("乙第一轮");
    await vi.waitFor(() => expect(has(pushed, "乙第一轮")).toBe(true));
    expect(has(pushed, "🤖【任务 #1】")).toBe(true); // 多条任务时带编号
    expect(has(pushed, "🤖【任务 #2】")).toBe(true);

    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(2));
    // 两条都在等 → 无编号时必须回编号提示（不猜）
    const dis = await injectTask("u1", "随便说点什么");
    expect(dis).toContain("2 条任务");
    expect(dis).toContain("#1");
    expect(dis).toContain("#2");
    // 指定编号 → 只喂那一条。连接已归还进程池（waiting 时），续跑拿到的可能是任意空闲连接；
    // 会话按 task.key 恢复，所以不能假设一定是原来那条连接。
    await injectTask("u1", "只回给乙", 2);
    await vi.waitFor(() => expect(conns.reduce((n, c) => n + c.ask.mock.calls.length, 0)).toBe(3));
    const resumed = conns.filter((c) => c.ask.mock.calls.length === 2);
    expect(resumed).toHaveLength(1); // 只有乙被喂了第二条，甲没被动过
    expect(resumed[0].ask.mock.calls[1][0]).toBe("只回给乙");
  });

  it("3 条任务都停在 waiting 时连接已归还，第 4 条仍能派发（pool maxConcurrent=3）", async () => {
    // 模拟 maxConcurrent=3 的进程池：连接没 release 就占名额，满 3 条 acquire 就拒
    const busy = new Set<ReturnType<typeof fakeConn>>();
    const waits = [deferred(), deferred(), deferred()];
    let n = 0;
    acquire.mockImplementation(async () => {
      if (busy.size >= 3) return { ok: false, problem: "worker 池已满（3/3）" };
      const c = fakeConn();
      if (n < waits.length) c.ask.mockReturnValueOnce(waits[n].promise);
      n++;
      conns.push(c);
      busy.add(c);
      return { ok: true, conn: c };
    });
    release.mockImplementation((c: ReturnType<typeof fakeConn>) => {
      busy.delete(c);
      idleConns.push(c);
    });

    for (let i = 0; i < 3; i++) {
      dispatchTask("u1", `做${i + 1}`);
      await vi.waitFor(() => expect(conns[i]?.ask).toHaveBeenCalledTimes(1));
      waits[i].resolve("等你回复");
    }
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(3));
    expect(busy.size).toBe(0); // 三条都在等回复：连接全还了，不占并发名额

    const ack = dispatchTask("u1", "做4");
    expect(ack).toContain("#4");
    await vi.waitFor(() => expect(conns.length).toBe(4)); // 第 4 条真的拿到了连接
    expect(hasActiveTask("u1")).toBe(true);
  });

  it("injectTask 不指定编号：一条 running + 一条 waiting → 喂在等的那条（谁在等就喂谁）", async () => {
    const a1 = deferred();
    const a2 = deferred();
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(a1.promise).mockReturnValueOnce(deferred().promise);
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(a2.promise);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "甲", { agentKey: "kiro" });
    dispatchTask("u1", "乙", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));
    a1.resolve("甲暂停，等你回话");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1)); // 甲 waiting，乙还在跑
    expect(await injectTask("u1", "回给甲")).toBe("");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(conns[0].ask.mock.calls[1][0]).toBe("回给甲");
  });

  it("结束指定编号只停那条；其它照跑", async () => {
    const a1 = deferred();
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(a1.promise).mockReturnValueOnce(deferred().promise);
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(deferred().promise);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "甲", { agentKey: "kiro" });
    dispatchTask("u1", "乙", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));

    a1.resolve("甲第一轮");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    const r = stopTask("u1", 1); // 甲在 waiting → 连接留着复用；乙仍在跑
    expect(r).toContain("#1");
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    expect(drop).not.toHaveBeenCalled();
    expect(listTasks("u1").map((t) => t.id)).toEqual([2]);
    expect(hasActiveTask("u1")).toBe(true);
  });

  it("结束正在跑的那条 → 杀掉它的连接（不是留着复用）；结束全部 → 两条都收", async () => {
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(deferred().promise); // 一直 running（不 resolve）
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(deferred().promise);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "甲", { agentKey: "kiro" });
    dispatchTask("u1", "乙", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));

    stopTask("u1", 1);
    await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(1)); // 正在跑的：只能杀
    expect(stopTask("u1", "all")).toContain("全部");
    await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(2));
    expect(hasActiveTask("u1")).toBe(false);
  });

  it("结束多条：一次收掉 1、2，不存在的编号单独说明，回执汇总成一条", async () => {
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(deferred().promise); // 一直在跑
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(deferred().promise);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "甲", { agentKey: "kiro" });
    dispatchTask("u1", "乙", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));

    let ok: boolean | undefined;
    const stopped: number[] = [];
    const r = stopTask("u1", [2, 1, 9], undefined, {
      onOutcome: (v) => {
        ok = v;
      },
      onStopped: (ids) => stopped.push(...ids),
    });
    expect(r).toContain("已结束 2 条任务（#1、#2）");
    expect(r).toContain("没有 #9 号");
    expect(ok).toBe(true);
    expect(stopped.sort()).toEqual([1, 2]);
    expect(hasActiveTask("u1")).toBe(false);
    await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(2));
  });

  it("无编号「结束任务」在多任务时拒绝并列出编号（不猜）", async () => {
    acquire.mockImplementation(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "甲");
    dispatchTask("u1", "乙");
    await vi.waitFor(() => expect(conns.length).toBe(2));
    const r = stopTask("u1");
    expect(r).toContain("指明编号");
    expect(r).toContain("#1");
    expect(hasActiveTask("u1")).toBe(true);
  });

  it("无编号结束：onStopped 报出唯一活任务和顺带取消的待开始任务", async () => {
    acquire.mockImplementation(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "甲");
    await vi.waitFor(() => expect(conns.length).toBe(1));
    dispatchTask("u1", "乙", { graceMs: 60_000 });
    dispatchTask("u1", "丙", { graceMs: 60_000 });
    expect(pendingTasks("u1").length).toBe(2);

    const stopped: number[] = [];
    const r = stopTask("u1", undefined, undefined, {
      onStopped: (ids) => stopped.push(...ids),
    });
    expect(r).toContain("已结束");
    expect(stopped.sort()).toEqual([1, 2, 3]);
  });

  it("结束全部任务：连「待继续」的记录一起清掉（不再回「当前没有正在运行的任务」）", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 3 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "interrupted",
            turns: 2,
            startedAt: 1,
          },
          {
            id: 2,
            userId: "u1",
            agent: "kiro",
            key: "task-2@u1",
            status: "interrupted",
            turns: 1,
            startedAt: 2,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    const r = stopTask("u1", "all");
    expect(r).toContain("已清掉 2 条待继续的任务记录");
    expect(r).toContain("#1、#2");
    expect(listTasks("u1").length).toBe(0);
  });

  it("结束全部任务：真的什么都没有时如实说没有，而不是「没有正在运行的任务」", async () => {
    initTasks(tmpDir);
    expect(stopTask("u1", "all")).toContain("没有要结束的任务");
  });

  it("池拒绝派发（并发上限）：如实回话，任务不留在表里", async () => {
    acquire.mockImplementationOnce(async () => ({
      ok: false,
      problem: "同时运行的任务数已达上限（3 个）",
    }));
    const ack = dispatchTask("u1", "做X");
    expect(ack).toContain("已派"); // 答复先发（编号已分配，之后才有结果）
    await vi.waitFor(() => expect(has(pushed, "已达上限")).toBe(true));
    expect(hasActiveTask("u1")).toBe(false);
    expect(listTasks("u1").length).toBe(0);
  });

  it("任务列表：编号/agent/状态/轮次/最近结果", async () => {
    const a1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("qoder");
      conns.push(c);
      c.ask.mockReturnValueOnce(a1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X", { agentKey: "qoder" });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    a1.resolve("我先问你一件事");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    const list = renderTaskList("u1");
    expect(list).toContain("#1");
    expect(list).toContain("| #1 | 💬 等你回复 |");
    expect(list).toContain("我先问你一件事 | — | qoder | 1 |");
    expect(list).toContain("等你回复");
    expect(list).toContain("| 1 |");
    expect(list).toContain("我先问你一件事");
  });

  it("任务结果全文：列表只显示 80 字摘要，指定任务回显不截断；找不到时列出已有编号", async () => {
    const long =
      "先看了下整体结构。\n" +
      "这条是第 2 行的译文，用来把总长度顶过 80 字，确保列表里的摘要会被截住而全文不会。\n".repeat(
        3,
      ) +
      "最后一行：结论。";
    const a1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("qoder");
      conns.push(c);
      c.ask.mockReturnValueOnce(a1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X", { agentKey: "qoder" });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    a1.resolve(long);
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));

    // 列表：换行压成空格、只到 80 字
    const row =
      renderTaskList("u1")
        .split("\n")
        .find((l) => l.startsWith("| #1 |")) ?? "";
    expect(row).toContain("先看了下整体结构。 这条是第 2 行");
    expect(row).not.toContain("最后一行：结论。");

    // 全文：不截断，也不压掉换行
    const full = renderTaskResult("u1", 1);
    expect(full).toContain("任务 #1 的最近结果");
    expect(full).toContain("（等你回复 · 1 轮）");
    expect(full).toContain(long);
    expect(full).toContain("最后一行：结论。");

    // 不存在的编号：如实说没有，并把已有编号给出来
    const missing = renderTaskResult("u1", 9);
    expect(missing).toContain("没有 #9");
    expect(missing).toContain("#1");
  });

  it("任务总览：按状态分条数 + 常用指令（无任务时也说清楚）", async () => {
    const empty = renderTaskOverview(listTasks("u1"));
    expect(empty).toContain("现在没有任务");
    expect(empty).toContain("任务列表");

    const a1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("qoder");
      conns.push(c);
      c.ask.mockReturnValueOnce(a1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X", { agentKey: "qoder" });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    const running = renderTaskOverview(listTasks("u1"));
    expect(running).toContain("一共有 1 条任务：运行中 1");
    // 为 0 的状态不啰嗝（手机上先看得到数字，不想多刷两行空的）
    expect(running).not.toContain("待继续 0");

    a1.resolve("我先问你一件事");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    expect(renderTaskOverview(listTasks("u1"))).toContain("等你回复 1");
  });

  it("指定 agent 只影响本条任务：不改默认任务大脑（worker 槽位保持 kiro）", async () => {
    dispatchTask("u1", "这条用 opencode", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    expect(listTasks("u1")[0]?.agent).toBe("opencode");
    expect(getAgent("worker").name).toBe("kiro"); // 回归护栏：`任务 <agent 名>：` 不再顺带改进程内默认
  });
});

describe("续跑时的上下文回顾", () => {
  it("把上一轮最后输出带进续跑提示，超长截断", async () => {
    expect(recapForResume(undefined)).toBe("");
    expect(recapForResume("   ")).toBe("");
    const short = recapForResume("已经改完 a.ts，下一步跑测试");
    expect(short).toContain("上一轮的最后输出");
    expect(short).toContain("已经改完 a.ts，下一步跑测试");
    const long = recapForResume("x".repeat(900));
    expect(long).toContain("x".repeat(800) + "…");
    expect(long).not.toContain("x".repeat(801));
  });

  it("回「继续」续跑时把上次输出一并交给 worker", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 4 },
        tasks: [
          {
            id: 3,
            userId: "u1",
            agent: "kiro",
            key: "task-3@u1",
            status: "running",
            turns: 2,
            lastOutput: "改好了 engine.ts，还剩文档没更新",
            startedAt: Date.now() - 60_000,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    expect(await injectTask("u1", "继续", 3)).toContain("正在按 #3 号任务续跑");
    await vi.waitFor(() => expect(conns.length).toBe(1));
    const prompt = conns[0].ask.mock.calls[0][0] as string;
    expect(prompt).toContain("上一轮的最后输出");
    expect(prompt).toContain("改好了 engine.ts，还剩文档没更新");
    expect(prompt).toContain("中断");
  });

  it("续跑的 agent 不可用 → 返回失败，不能报成功", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 10 },
        tasks: [
          {
            id: 9,
            userId: "u1",
            agent: "no-such-agent",
            key: "task-9@u1",
            status: "running",
            turns: 1,
            startedAt: Date.now() - 60_000,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    let outcome: boolean | undefined;
    let failure: string | undefined;
    const r = await injectTask("u1", "继续", 9, undefined, {
      onOutcome: (v) => {
        outcome = v;
      },
      onFailure: (code) => {
        failure = code;
      },
    });
    expect(r).toContain("接不上");
    expect(outcome).toBe(false);
    expect(failure).toBe("internal_error");
  });

  it("协作提示带账号参数和 --json，命令可以直接跑通", async () => {
    const hint = collabHint(3, "acc-1");
    expect(hint).toContain("task-list");
    expect(hint).toContain("task-show <编号>");
    expect(hint).toContain("acc-1");
    expect(hint).toContain("--from 3 --json");
    expect(hint.match(/--json/g)?.length).toBe(4);
    expect(hint).toContain("task-whoami");
    expect(hint).toContain("wemind_task_list");
  });
});

describe("任务表写入磁盘与重启续跑", () => {
  it("重启后未完成的标「待继续」，编号接着排不归零；回「继续」才拉进程续跑（strictResume）", async () => {
    // 模拟上次运行留下的一条 running 任务
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 8 },
        tasks: [
          {
            id: 7,
            userId: "u1",
            agent: "kiro",
            key: "task-7@u1",
            status: "running",
            turns: 3,
            startedAt: Date.now() - 60_000,
          },
        ],
      }),
    );
    const out = initTasks(tmpDir);
    expect(out.interrupted).toEqual([7]);
    expect(listTasks("u1")[0].status).toBe("interrupted");
    expect(renderTaskList("u1")).toContain("待继续");
    expect(hasActiveTask("u1")).toBe(false); // 不自动恢复

    // 新任务接着 8 号（不复用 7）
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    expect(dispatchTask("u1", "新活")).toContain("#8");

    // 回「继续」→ 续跑 7 号：拉进程 + strictResume（要求上下文真的接上）
    const resumed = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(resumed.promise);
      return { ok: true, conn: c };
    });
    const r7 = await injectTask("u1", "继续", 7);
    await vi.waitFor(() => expect(conns.length).toBe(2));
    const conn7 = conns[1];
    await vi.waitFor(() => expect(conn7.ask).toHaveBeenCalledTimes(1));
    expect(conn7.ask.mock.calls[0][1]).toBe("task-7@u1"); // 沿用原会话键
    expect(conn7.ask.mock.calls[0][3]).toMatchObject({ strictResume: true });
    expect(conn7.ask.mock.calls[0][0]).toContain("中断");
    // 这条任务没有 lastOutput（上次没来得及推送），就不要凭空编一段
    expect(conn7.ask.mock.calls[0][0]).not.toContain("上一轮的最后输出");
    // 续跑提示走**返回值**（微信侧把它当答复发出去、CLI 侧当答复收下），不再只 push
    expect(r7).toContain("正在按 #7 号任务续跑");
    // 续跑里的 agent 已被确认为「kiro」
    expect(listTasks("u1").find((t) => t.id === 7)?.ag?.name).toBe("kiro");
    resumed.resolve("接着干");
    await vi.waitFor(() => expect(has(pushed, "接着干")).toBe(true));
  });

  it("全部继续：把「待继续」的都恢复运行（重启后等回复的也算「待继续」）", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 3 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "interrupted",
            turns: 1,
          },
          {
            id: 2,
            userId: "u1",
            agent: "kiro",
            key: "task-2@u1",
            status: "interrupted",
            turns: 1,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    acquire.mockImplementation(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    const r = await resumeAllInterrupted("u1");
    await vi.waitFor(() => expect(conns.length).toBe(2));
    expect(r).toContain("已提交 2 条任务继续运行：#1、#2");
    expect(r).toContain("全部结束");
    expect(conns[0].ask.mock.calls[0][3]).toMatchObject({ strictResume: true });
    expect(listTasks("u1").filter((t) => t.status === "interrupted").length).toBe(0);
  });

  it("全部继续：没有待继续的任务时直接说清楚", async () => {
    expect(await resumeAllInterrupted("nobody")).toContain("没有「待继续」的任务");
  });

  it("多条「待继续」任务时裸「继续」不替你选：进任务侧、回编号清单", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 3 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "running",
            turns: 1,
            startedAt: 1,
          },
          {
            id: 2,
            userId: "u1",
            agent: "kiro",
            key: "task-2@u1",
            status: "running",
            turns: 1,
            startedAt: 2,
          },
        ],
      }),
    );
    expect(initTasks(tmpDir).interrupted).toEqual([1, 2]);
    // injectTask 在「活跃 0 条 + 已中断多条」时不替用户挑（微信侧现在要求 `#N 继续`，这是兜底口径）
    expect(await injectTask("u1", "继续")).toContain("有 2 条「待继续」的任务");
    expect(conns.length).toBe(0); // 没起进程
  });

  it("重启后「等你回复」的任务不再变成待继续；下条消息直接接回会话（restart 版前言）", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "waiting",
            turns: 3,
            startedAt: 1,
            lastOutput: "🤖【任务 #1】\n上一轮已经跑完的结果",
          },
        ],
      }),
    );
    // waiting = 上一轮完整结束：重启不改写它的状态（进程没了不影响这个事实）
    const out = initTasks(tmpDir);
    expect(out.interrupted).toEqual([]);
    expect(listTasks("u1")[0].status).toBe("waiting");

    // 普通消息能正常送达：拉进程 + 严格恢复，前言是 restart 版（不吓唬它「可能重复动作」）
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    expect(await injectTask("u1", "看下进度", 1)).toContain("正在接回 #1 号任务的会话");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    const prompt = String(conns[0].ask.mock.calls[0][0]);
    expect(prompt).toContain("daemon 重启过");
    expect(prompt).not.toContain("核对上一步");
    expect(conns[0].ask.mock.calls[0][3]).toMatchObject({ strictResume: true });
  });

  it("任务列表：一条任务一行，列序为编号 / 状态 / 最近结果 / 用量 / agent / 轮次 / 时长", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 3 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "interrupted",
            turns: 5,
            startedAt: Date.now() - 3_600_000,
            lastOutput: "第一行\n第二行",
            usage: { used: 45000, size: 200000, at: Date.now() },
          },
        ],
      }),
    );
    initTasks(tmpDir);
    const list = renderTaskList("u1");
    // 标题带待继续计数；每条任务一行，全部字段都在表格里（手机端可左右滑动）
    expect(list.startsWith("📋 任务（1 条 · 1 个待继续）")).toBe(true);
    expect(list).toContain("| #1 | ⏸️ 待继续 | 第一行 第二行 | 45k/200k | kiro | 5 |");
    expect(list).toContain("「待继续」= 进程不在了");
    expect(list).toContain("全部继续");
    // 裸「#N」是设收件人，不是「看它最近在做什么」——近况就在表格里，别引导用户发错
    expect(list).not.toContain("看它最近在做什么");
    // 运行中同样带最近结果：最想先看到的信息排在编号、状态之后
    const [t] = listTasks("u1");
    t.status = "running";
    t.lastOutput = "运行中的输出也该出现在列表里";
    const live = renderTaskList("u1");
    expect(live).toContain(
      "| #1 | ▶️ 运行中 | 运行中的输出也该出现在列表里 | 45k/200k | kiro | 5 |",
    );
    expect(live).not.toContain("待继续」= 进程不在了");
  });
  it("无编号「继续」也能续跑（微信侧走的就是这条路）；日常提问不会被陈旧的中断任务吞掉", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "running",
            turns: 1,
            startedAt: Date.now() - 1000,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    expect(interruptedTasks("u1").map((t) => t.id)).toEqual([1]);

    // 微信侧 2026-12-09 起不再用裸「继续」续跑任务（要 `#N 继续` / 「全部继续」）；
    // 这里只锁 injectTask 自身的兜底口径：0 条在跑 + 1 条已中断时按它续跑。
    const resumed = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(resumed.promise);
      return { ok: true, conn: c };
    });
    expect(await injectTask("u1", "继续")).toContain("正在按 #1 号任务续跑"); // 续跑提示即答复（两个入口共用）
    await vi.waitFor(() => expect(conns.length).toBe(1));
    expect(conns[0].ask.mock.calls[0][1]).toBe("task-1@u1"); // 沿用原会话键
    expect(conns[0].ask.mock.calls[0][3]).toMatchObject({ strictResume: true });
    resumed.resolve("done");
    await vi.waitFor(() => expect(has(pushed, "done")).toBe(true));
  });

  it("续跑接不上（会话没了）→ 回到「待继续」并如实报错，不假装续上", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "waiting",
            turns: 1,
            startedAt: 1,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(
        Promise.reject(
          new Error(
            "接不上原会话 sess-old（该 agent 不支持恢复、或这条会话已被它自己清理）。重试还是同一个结果——想重来请结束这条任务后重新派一条（把进展写进新任务里）。",
          ),
        ),
      );
      return { ok: true, conn: c };
    });
    await injectTask("u1", "继续");
    await vi.waitFor(() => expect(has(pushed, "这次接不上")).toBe(true));
    expect(listTasks("u1")[0].status).toBe("interrupted"); // 回到可重试状态
    expect(hasActiveTask("u1")).toBe(false);
    expect(has(pushed, "结束任务 1")).toBe(true); // 给出真正的出路，而不是劝「重述一遍」
    // 会话映射保留（登记/当前会话不动）：接不上是 agent 侧的会话没了，不是要伪造一次恢复
    expect(conns[0].sessions).toEqual([]);
  });

  it("续跑时进程起不来（agent 不可用/池满）→ 不删任务记录，仍留在「待继续」里可再试", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 2 },
        tasks: [
          {
            id: 1,
            userId: "u1",
            agent: "kiro",
            key: "task-1@u1",
            status: "interrupted",
            turns: 1,
            startedAt: 1,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    acquire.mockImplementationOnce(async () => ({
      ok: false,
      problem: "已达并发上限（3）",
    }));
    await injectTask("u1", "继续");
    await vi.waitFor(() => expect(has(pushed, "没起得来")).toBe(true));
    // 关键：记录还在（新派发起不来才该删——用户是照着「修好后回继续」来的，删掉等于把承诺作废）
    expect(listTasks("u1").map((t) => t.id)).toEqual([1]);
    expect(interruptedTasks("u1").map((t) => t.id)).toEqual([1]);
    expect(has(pushed, "任务记录还在")).toBe(true);
    expect(renderTaskList("u1")).toContain("没起得来"); // 最近结果说清为什么没动
  });

  it("「结束任务 <编号>」可清掉待继续任务的记录（不再占着编号）", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({
        version: 1,
        nextId: { u1: 3 },
        tasks: [
          {
            id: 2,
            userId: "u1",
            agent: "kiro",
            key: "task-2@u1",
            status: "running",
            turns: 0,
            startedAt: 1,
          },
        ],
      }),
    );
    initTasks(tmpDir);
    expect(stopTask("u1", 2)).toContain("清掉");
    expect(listTasks("u1").length).toBe(0);
    // 清理已落到磁盘：重新读回表里没有它
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, "tasks.json"), "utf-8"));
    expect(onDisk.tasks).toEqual([]);
  });
});

/**
 * CLI 侧的答复：`wemind task` 这类命令丢完命令就再也看不见结果，于是只能自己编「已派发」——
 * 达上限被拒、agent 起不来都会被报成成功（甚至报成上一条任务的编号，因为 `active` 本来就是 true）。
 * 这里钉死「答复等起进程有结果」「失败答复就是失败」。
 */
describe("本地命令的答复（daemon 说了才算）", () => {
  it("派发成功：**起进程之后**才答复「已派发 #1」", async () => {
    const r = dispatchTask("u1", "做X", { agentKey: "kiro", ackId: "ack-1" });
    expect(r).toContain("已派发任务 #1"); // dispatchTask 当场返回的文案仍给微信侧用
    // 一律带编号；「回话」由任务就绪推送负责，这里不重复；「收掉」统一说「结束」
    expect(r).toContain("结束发「结束任务 1」");
    expect(r).not.toContain("回话发");
    expect(r).not.toContain("已派给工作机执行");
    expect(acks.length).toBe(0); // 进程还没起来 → 还不能说「派上了」
    await vi.waitFor(() => expect(acks.length).toBe(1));
    expect(acks[0].id).toBe("ack-1");
    expect(acks[0].text).toContain("已派发任务 #1");
    expect(acks[0].text).toContain("kiro");
  });

  it("表里没有别的任务、也没写 agent 名：一样带编号", async () => {
    expect(listTasks("u9")).toEqual([]);
    const r = dispatchTask("u9", "做Y");
    expect(r).toContain("已派发任务 #1");
    expect(r).toContain("结束发「结束任务 1」");
  });

  it("达上限被拒：答复是那句警告（不是「已派发」），任务也不留在表里", async () => {
    acquire.mockImplementationOnce(async () => ({
      ok: false,
      problem:
        "同时运行的任务数已达上限（2 个）。等一个跑完，或先「结束任务 <编号>」收掉不再需要的。",
    }));
    dispatchTask("u1", "做X", { agentKey: "kiro", ackId: "ack-2" });
    await vi.waitFor(() => expect(acks.length).toBe(1));
    expect(acks[0].text).toContain("没起得来");
    expect(acks[0].text).toContain("上限");
    expect(acks[0].text).not.toContain("已派发");
    expect(listTasks("u1").length).toBe(0);
  });

  it("正文为空 / agent 用不了：当场答复，不派也不占编号", async () => {
    dispatchTask("u1", "   ", { ackId: "ack-3" });
    expect(acks[0].text).toContain("空");
    dispatchTask("u1", "做X", { agentKey: "不存在的 agent", ackId: "ack-4" });
    expect(acks[1].text.startsWith("❌")).toBe(true);
    expect(listTasks("u1").length).toBe(0);
  });

  it("回复：编号不存在 → 答复带上那句「没有 #9 号任务」（原先只进 daemon 日志）", async () => {
    expect(await injectTask("u1", "继续", 9, "ack-5")).toContain("没有 #9 号任务");
    expect(acks[0]).toEqual({
      id: "ack-5",
      text: "没有 #9 号任务。当前没有任务。",
    });
  });

  it("回复成功（送进 waiting 的任务）：答复是空文案——CLI 据此**立刻**用自己的措辞，不干等超时", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(deferred().promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X", { ackId: "ack-6" });
    await vi.waitFor(() => expect(conns.length).toBe(1));
    r1.resolve("问完了");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    acks = [];
    expect(await injectTask("u1", "按 B 做", undefined, "ack-7")).toBe("");
    expect(acks).toEqual([{ id: "ack-7", text: "" }]); // 空文案＝「已送达，无别的话」；不写空行、不让人干等
  });

  it("结束：答复就是 daemon 的真实结果（含「没有 #9 号正在运行的任务」这类否定答案）", async () => {
    expect(stopTask("u1", 9, "ack-8")).toContain("没有 #9 号正在运行的任务");
    expect(acks[0].text).toContain("没有 #9 号正在运行的任务");
  });

  it("没有 ackId 时一切照旧（微信侧指令本来就有自己的答复）", async () => {
    expect(dispatchTask("u1", "做X")).toContain("已派");
    expect(await injectTask("u1", "继续", 9)).toContain("没有 #9 号任务");
    expect(stopTask("u1", 9)).toContain("没有 #9 号正在运行的任务");
    expect(acks).toEqual([]);
  });
});

describe("结束任务时的收尾容错", () => {
  it("等回复的任务：连接在 waiting 时就已归还，结束任务不再二次 release，会话映射保留", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    r1.resolve("选 A 还是 B？");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    const conn = conns[0];
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(conn); // 进入 waiting 之前就还了，不是等到「结束任务」
    // 会话映射写在任务表所在目录：结束任务不再清掉它，之后可凭聊天记录恢复
    const mapFile = path.join(tmpDir, "worker-sessions.json");
    fs.writeFileSync(mapFile, JSON.stringify({ "kiro:task-1@u1": "sess-1" }));
    conn.dropSession = vi.fn((_k: string) => {
      throw new Error("不该在无连接时调用");
    });
    expect(() => stopTask("u1", 1)).not.toThrow();
    expect(release).toHaveBeenCalledTimes(1); // 不重复 release
    expect(drop).not.toHaveBeenCalled();
    expect(hasActiveTask("u1")).toBe(false);
    expect(JSON.parse(fs.readFileSync(mapFile, "utf-8"))).toEqual({ "kiro:task-1@u1": "sess-1" });
  });

  it("正在跑的任务：detachSession 抛错也力杀（drop 不被跳过）", async () => {
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(deferred<string>().promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "长任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    const conn = conns[0];
    conn.detachSession = vi.fn((_k: string) => {
      throw new Error("ENOSPC: session-cwd.json");
    });
    expect(() => stopTask("u1", 1)).toThrow(/ENOSPC/);
    expect(drop).toHaveBeenCalledWith(conn);
    expect(hasActiveTask("u1")).toBe(false);
  });
});

describe("媒体：图片随指令进入任务回合（收件人模式）", () => {
  it("dispatchTask 带 images：首轮 ask 收到图片 + onTaskId 回调", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    const seen: number[] = [];
    dispatchTask("u1", "看看这些", {
      images: [{ data: "AAA", mimeType: "image/png" }],
      onTaskId: (id) => seen.push(id),
    });
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    expect(conns[0].ask.mock.calls[0][3]).toMatchObject({
      images: [{ data: "AAA", mimeType: "image/png" }],
    });
    expect(seen).toEqual([1]);
    r1.resolve("看完了");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
  });

  it("waiting 态 injectTask 带 images：续跑轮 ask 收到图片 + onTaskId", async () => {
    const r1 = deferred();
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise).mockReturnValueOnce(r2.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    r1.resolve("要哪张？");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    const seen: number[] = [];
    await injectTask("u1", "", 1, undefined, {
      images: [{ data: "BBB", mimeType: "image/jpeg" }],
      onTaskId: (id) => seen.push(id),
    });
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(conns[0].ask.mock.calls[1][3]).toMatchObject({
      images: [{ data: "BBB", mimeType: "image/jpeg" }],
    });
    expect(seen).toEqual([1]);
    r2.resolve("好了");
  });

  it("只带图片、无正文：允许注入；无图无正文才报错", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalledTimes(1));
    r1.resolve("等你发图");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(1));
    expect(
      await injectTask("u1", "", 1, undefined, {
        images: [{ data: "C", mimeType: "image/png" }],
      }),
    ).toBe("");
    await vi.waitFor(() => expect(conns[0].ask).toHaveBeenCalledTimes(2));
    expect(await injectTask("u1", "", 1)).toBe("要回给任务的内容是空的。");
  });

  it("findRecipientTask：只认属于该用户且存在的编号", async () => {
    const r1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(r1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "做X");
    await vi.waitFor(() => expect(findRecipientTask("u1", 1)).not.toBeNull());
    expect(findRecipientTask("u2", 1)).toBeNull();
    expect(findRecipientTask("u1", 99)).toBeNull();
  });

  it("onTaskId 只在真的定位到任务时触发：没有任务 / 多条歧义都不误 arm", async () => {
    const seen: number[] = [];
    // 一条任务都没有：不 arm（也不会凭空设收件人）
    expect(
      await injectTask("u1", "在吗", undefined, undefined, {
        onTaskId: (id) => seen.push(id),
      }),
    ).toBe("");
    expect(seen).toEqual([]);

    const a1 = deferred();
    const a2 = deferred();
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        conns.push(c);
        c.ask.mockReturnValueOnce(a1.promise);
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        conns.push(c);
        c.ask.mockReturnValueOnce(a2.promise);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "任务甲", { agentKey: "kiro" });
    dispatchTask("u1", "任务乙", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));
    a1.resolve("甲在等");
    a2.resolve("乙在等");
    await vi.waitFor(() => expect(awaitingTasks("u1").length).toBe(2));

    // 多条都在等、又没给编号：回编号清单，不能替用户挑一条去 arm
    expect(
      await injectTask("u1", "随便说点什么", undefined, undefined, {
        onTaskId: (id) => seen.push(id),
      }),
    ).toContain("2 条任务");
    expect(seen).toEqual([]);

    // 指明编号才 arm
    await injectTask("u1", "只回给乙", 2, undefined, {
      onTaskId: (id) => seen.push(id),
    });
    expect(seen).toEqual([2]);
  });

  it("onOutcome 区分「真交出」与「找不到」：返回值非空不等于失败", async () => {
    const outcomes: boolean[] = [];
    // 没有这条任务 → 失败
    await injectTask("u1", "在吗", 42, undefined, {
      onOutcome: (ok) => outcomes.push(ok),
    });
    expect(outcomes).toEqual([false]);

    const a1 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      conns.push(c);
      c.ask.mockReturnValueOnce(a1.promise);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "任务甲", { agentKey: "kiro" });
    await vi.waitFor(() => expect(conns.length).toBe(1));
    // 正在跑：进 pendingInjects，算交出去了（虽然回执是一句人话）
    await injectTask("u1", "补充一句", 1, undefined, {
      onOutcome: (ok) => outcomes.push(ok),
    });
    expect(outcomes).toEqual([false, true]);
    a1.resolve("甲完成");
  });
});

describe("pending / grace / context（brain 主动派活）", () => {
  it("graceMs 只建 pending，不立刻占 worker；beginTask 才启动", async () => {
    const a = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      conns.push(c);
      c.ask.mockReturnValueOnce(a.promise);
      return { ok: true, conn: c };
    });
    const ack = dispatchTask("u1", "做X", { graceMs: 10_000, origin: "brain" });
    expect(ack).toContain("⏳");
    expect(pendingTasks("u1").map((t) => t.id)).toEqual([1]);
    expect(acquire).not.toHaveBeenCalled();

    expect(beginTask(1)).toBe(true);
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(1));
    a.resolve("完成");
  });

  it("stopTask 能取消尚未开始的 pending，不占 worker", async () => {
    dispatchTask("u1", "做X", { graceMs: 10_000 });
    expect(stopTask("u1", 1)).toContain("🧹");
    expect(pendingTasks("u1")).toEqual([]);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("context 会拼进 worker 的第一条指令，而不是丢给用户", async () => {
    const a = deferred();
    const c = fakeConn();
    conns.push(c);
    c.ask.mockReturnValueOnce(a.promise);
    acquire.mockImplementationOnce(async () => ({ ok: true, conn: c }));
    dispatchTask("u1", "做X", { context: "用户明天要看", graceMs: 1 });
    beginTask(1);
    await vi.waitFor(() => expect(c.ask).toHaveBeenCalled());
    expect(c.ask.mock.calls[0]?.[0]).toContain("[任务]\n做X");
    expect(c.ask.mock.calls[0]?.[0]).toContain("[背景]\n用户明天要看");
    a.resolve("完成");
  });

  it("taskDigest 只列未完成，pending 优先且总长受限", async () => {
    dispatchTask("u1", "任务一", { graceMs: 10_000, origin: "brain" });
    const d = taskDigest("u1", Date.now(), 120);
    expect(d).toContain("#1");
    expect(d).toContain("10s 内可拒绝");
    expect(d.length).toBeLessThanOrEqual(120);
  });

  it("剥掉 pi 的技能/扩展清单前缀，保留正文", async () => {
    const raw = [
      "## Skills",
      "- C:\\Users\\x\\.pi\\agent\\skills\\a\\SKILL.md",
      "## Extensions",
      "- C:\\Users\\x\\.pi\\agent\\extensions\\kero.ts",
      "- npm:billion-context",
      "  - index.ts",
      "**正文开始**",
      "这里是任务结果。",
    ].join("\n");
    const cleaned = stripWorkerContextEcho(raw);
    expect(cleaned).toBe("**正文开始**\n这里是任务结果。");
    expect(stripWorkerContextEcho("普通结果")).toBe("普通结果");
  });
});

describe("协作可发现性（摘要、消息头、错误提示）", () => {
  it("派发时把任务摘要写入任务表（折叠空白，取前 80 字）", async () => {
    const r = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(r.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "  修复   评审问题\n并给出清单  ");
    expect(listTasks("u1")[0]?.summary).toBe("修复 评审问题 并给出清单");
    r.resolve("完成");

    const long = "甲".repeat(100);
    const r2 = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(r2.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", long);
    const summary = listTasks("u1").find((t) => t.id === 2)?.summary;
    expect(summary).toBe(`${"甲".repeat(80)}…`);
    r2.resolve("完成");
  });

  async function twoTasksAndSend(expectsReply: boolean): Promise<string> {
    const aTurn = deferred();
    const bTurn = deferred();
    const bSecond = deferred();
    acquire
      .mockImplementationOnce(async () => {
        const c = fakeConn("kiro");
        c.ask.mockReturnValueOnce(aTurn.promise);
        conns.push(c);
        return { ok: true, conn: c };
      })
      .mockImplementationOnce(async () => {
        const c = fakeConn("opencode");
        c.ask.mockReturnValueOnce(bTurn.promise).mockReturnValueOnce(bSecond.promise);
        conns.push(c);
        return { ok: true, conn: c };
      });
    dispatchTask("u1", "修复评审问题", { agentKey: "kiro" });
    dispatchTask("u1", "处理别的", { agentKey: "opencode" });
    await vi.waitFor(() => expect(conns.length).toBe(2));
    injectTask("u1", "请看报告", 2, undefined, {
      meta: {
        messageId: "msg-1",
        fromTaskId: 1,
        fromRole: "worker",
        expectsReply,
        createdAt: 1,
      },
    });
    bTurn.resolve("第一轮完成");
    await vi.waitFor(() => expect(conns[1]!.ask.mock.calls.length).toBe(2));
    const sent = String(conns[1]!.ask.mock.calls[1]![0]);
    aTurn.resolve("完成");
    bSecond.resolve("完成");
    return sent;
  }

  it("消息头带发送方摘要、agent、状态和 CLI 回信指引（expectsReply=false）", async () => {
    expect(await twoTasksAndSend(false)).toBe(
      "[协作消息 msg-1 来自 #1（修复评审问题 · kiro · 运行中）]\n" +
        '回信：task-reply 1 "…" --from 2 --json\n' +
        "请看报告",
    );
  });

  it("expectsReply=true 时第二行保留「需要回复」并可照抄执行", async () => {
    expect(await twoTasksAndSend(true)).toBe(
      "[协作消息 msg-1 来自 #1（修复评审问题 · kiro · 运行中）]\n" +
        '需要回复，用 task-reply 1 "…" --from 2 --json\n' +
        "请看报告",
    );
  });

  it("发送方不存在 → 消息头只写 #编号", async () => {
    const bTurn = deferred();
    const bSecond = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn("kiro");
      c.ask.mockReturnValueOnce(bTurn.promise).mockReturnValueOnce(bSecond.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "处理别的");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    injectTask("u1", "你好", 1, undefined, {
      meta: {
        messageId: "m-x",
        fromTaskId: 99,
        fromRole: "worker",
        expectsReply: false,
        createdAt: 1,
      },
    });
    bTurn.resolve("第一轮完成");
    await vi.waitFor(() => expect(conns[0]!.ask.mock.calls.length).toBe(2));
    expect(String(conns[0]!.ask.mock.calls[1]![0])).toBe(
      '[协作消息 m-x 来自 #99]\n回信：task-reply 99 "…" --from 1 --json\n你好',
    );
    bSecond.resolve("完成");
  });

  it("编号不存在时列出已有编号（最多 5 条，超过提示看全部）", async () => {
    const tasks = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      userId: "u1",
      agent: "kiro",
      key: `task-${i + 1}@u1`,
      status: "waiting",
      turns: 1,
      startedAt: 1,
      summary: `任务${i + 1}`,
    }));
    fs.writeFileSync(
      path.join(tmpDir, "tasks.json"),
      JSON.stringify({ version: 1, nextId: { u1: 7 }, tasks }),
    );
    initTasks(tmpDir);
    const msg = await injectTask("u1", "继续", 99);
    expect(msg).toContain(
      "没有 #99 号任务。现有：#1（任务1）、#2（任务2）、#3（任务3）、#4（任务4）、#5（任务5）等 6 条，用 task-list 看全部。",
    );
    expect(msg).not.toContain("#6");
  });
});

describe("恢复已结束任务", () => {
  const candidate = {
    taskId: 12,
    sessionId: "sess-12",
    agent: "kiro",
    origin: "user",
    summary: "修复登录失败",
    snippet: "测试已经通过",
    startedAt: 1_700_000_000_000,
    lastAt: 1_700_000_001_000,
    turns: 3,
  };

  it("按编号恢复：接回原会话、释放连接，状态停在「等你回复」且不自动运行", async () => {
    openHistoryForRead.mockReturnValue({} as never);
    findEndedTaskById.mockReturnValue(candidate);

    const text = await restoreTask("u1", 12);
    expect(text).toContain("✅ 已恢复 #12 号任务（kiro）");
    expect(text).toContain("状态：等你回复");
    expect(text).toContain("不会自动运行");
    expect(findEndedTaskById).toHaveBeenCalledWith({}, "u1", 12);

    const conn = conns[0]!;
    expect(conn.restoreSession).toHaveBeenCalledWith("task-12@u1", "sess-12", tmpDir);
    expect(conn.cwd).toBe("/saved-cwd");
    expect(release).toHaveBeenCalledWith(conn);
    expect(conn.ask).not.toHaveBeenCalled();

    const tasks = listTasks("u1");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 12,
      agent: "kiro",
      status: "waiting",
      restored: true,
      summary: "修复登录失败",
      lastOutput: "测试已经通过",
    });
  });

  it("恢复后下一条消息用中性「历史恢复」提示，不冒充中断或重启", async () => {
    openHistoryForRead.mockReturnValue({} as never);
    findEndedTaskById.mockReturnValue(candidate);
    await restoreTask("u1", 12);
    const conn = conns[0]!;
    const turn = deferred();
    conn.ask.mockReturnValueOnce(turn.promise);

    const reply = await injectTask("u1", "接着做", 12);
    expect(reply).toContain("正在按 #12 号任务继续");
    await vi.waitFor(() => expect(conn.ask).toHaveBeenCalledTimes(1));
    const prompt = String(conn.ask.mock.calls[0]![0]);
    expect(prompt).toContain("这条任务之前已结束，现在从历史恢复");
    expect(prompt).toContain("接着做");
    expect(prompt).not.toContain("上一轮没跑完");
    expect(prompt).not.toContain("daemon 重启过");

    turn.resolve("完成了");
    await vi.waitFor(() => expect(listTasks("u1")[0]!.status).toBe("waiting"));
  });

  it("同一任务并发恢复只接一次会话，另一请求复用结果", async () => {
    openHistoryForRead.mockReturnValue({} as never);
    findEndedTaskById.mockReturnValue(candidate);
    const gate = deferred<string>();
    const before = acquire.mock.calls.length;
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.restoreSession.mockImplementationOnce(async () => {
        await gate.promise;
        return "sess-12";
      });
      conns.push(c);
      return { ok: true, conn: c };
    });

    const p1 = restoreTask("u1", 12);
    const p2 = restoreTask("u1", 12);
    await vi.waitFor(() => expect(acquire.mock.calls.length).toBe(before + 1));
    gate.resolve("ok");
    const [a, b] = await Promise.all([p1, p2]);
    expect(a).toContain("✅ 已恢复 #12 号任务");
    expect(b).toBe(a);
    expect(acquire.mock.calls.length).toBe(before + 1);
  });

  it("原会话接不上时报错，不写入任务表，也不留下假任务", async () => {
    openHistoryForRead.mockReturnValue({} as never);
    findEndedTaskById.mockReturnValue(candidate);
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.restoreSession.mockRejectedValueOnce(new Error("接不上原会话 sess-12"));
      conns.push(c);
      return { ok: true, conn: c };
    });

    const text = await restoreTask("u1", 12);
    expect(text).toContain("❌ 恢复 #12 号任务失败");
    expect(text).toContain("接不上原会话 sess-12");
    expect(listTasks("u1")).toEqual([]);
    expect(drop).toHaveBeenCalledWith(conns[0]);
    expect(release).not.toHaveBeenCalledWith(conns[0]);
  });

  it("关键词只列候选、不自动恢复，并提示怎么选", async () => {
    openHistoryForRead.mockReturnValue({} as never);
    searchEndedTasks.mockReturnValue({
      candidates: [candidate],
      total: 2,
      query: "登录",
    });

    const text = await restoreTask("u1", undefined, "登录");
    expect(text).toContain("找到 2 条可能匹配「登录」的已结束任务");
    expect(text).toContain("#12 · kiro · 3 轮");
    expect(text).toContain("修复登录失败");
    expect(text).toContain("恢复任务 12");
    expect(text).toContain("还有 1 条没显示");
    expect(findEndedTaskById).not.toHaveBeenCalled();
    expect(listTasks("u1")).toEqual([]);
    expect(searchEndedTasks).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ userId: "u1", query: "登录", activeTaskIds: [] }),
    );
  });

  it("还在任务表里的编号直接提示，不走恢复", async () => {
    const turn = deferred();
    acquire.mockImplementationOnce(async () => {
      const c = fakeConn();
      c.ask.mockReturnValueOnce(turn.promise);
      conns.push(c);
      return { ok: true, conn: c };
    });
    dispatchTask("u1", "正在跑的任务");
    await vi.waitFor(() => expect(conns[0]?.ask).toHaveBeenCalled());
    openHistoryForRead.mockReturnValue({} as never);

    const text = await restoreTask("u1", 1);
    expect(text).toContain("#1 还在任务列表里");
    expect(findEndedTaskById).not.toHaveBeenCalled();
    turn.resolve("完成");
    await vi.waitFor(() => expect(listTasks("u1")[0]!.status).toBe("waiting"));
  });

  it("没有聊天记录库时明确报错", async () => {
    openHistoryForRead.mockReturnValue(undefined);
    const text = await restoreTask("u1", undefined, "登录");
    expect(text).toContain("❌ 还没有聊天记录");
    expect(text).toContain("找不到可恢复的已结束任务");
  });
});
