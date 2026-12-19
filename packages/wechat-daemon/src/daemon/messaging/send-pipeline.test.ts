import { describe, expect, it } from "vitest";

import { MessageState } from "@wemind/wechat-ilink-core";
import { PendingPushes } from "./pending-push.js";
import { SendPipeline, type SendPipelineDeps } from "./send-pipeline.js";

class ParamError extends Error {}

type Harness = {
  pipeline: SendPipeline;
  sent: Array<{
    to: string;
    text: string;
    state: number;
    ctx?: string;
    at: number;
    runId?: string;
  }>;
  files: Array<{ to: string; text: string }>;
  images: Array<{ to: string; bytes: Buffer }>;
  attachments: Array<{ to: string; fileName: string; kind: string; bytes: Buffer }>;
  items: Array<{ to: string; type?: number; ctx?: string }>;
  errors: unknown[];
  logs: string[];
  advanced: () => number;
  setSendText: (fn: SendPipelineDeps["sendText"]) => void;
  setSendFile: (fn: SendPipelineDeps["sendFileMd"]) => void;
};

function harness(overrides: Partial<SendPipelineDeps> = {}): Harness {
  let now = 1000;
  const sent: Harness["sent"] = [];
  const files: Harness["files"] = [];
  const images: Harness["images"] = [];
  const attachments: Harness["attachments"] = [];
  const items: Harness["items"] = [];
  const errors: unknown[] = [];
  const logs: string[] = [];
  let sendText: SendPipelineDeps["sendText"] = async (
    to,
    ctx,
    text,
    state,
    _fallbackToken,
    runId,
  ) => {
    sent.push({ to, text, state, ctx, at: now, runId });
  };
  let sendFileMd: SendPipelineDeps["sendFileMd"] = async (to, _ctx, text) => {
    files.push({ to, text });
  };
  const pipeline = new SendPipeline({
    sendText: (to, ctx, text, state, fallbackToken, runId) =>
      sendText(to, ctx, text, state, fallbackToken, runId),
    sendImage: async (to, _ctx, bytes) => {
      images.push({ to, bytes });
    },
    sendFile: async (to, _ctx, bytes, fileName, kind) => {
      attachments.push({ to, fileName, kind, bytes });
    },
    sendItem: async (to, ctx, item) => {
      items.push({ to, type: item.type, ctx });
    },
    sendFileMd: (to, ctx, text) => sendFileMd(to, ctx, text),
    onSendError: (e) => errors.push(e),
    isParamError: (e) => e instanceof ParamError,
    log: (...args) => logs.push(args.map(String).join(" ")),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    minGapMs: 100,
    consecLimit: 10,
    mdThreshold: 0,
    pendingBatch: 2,
    pending: new PendingPushes(20),
    ...overrides,
  });
  return {
    pipeline,
    sent,
    files,
    images,
    attachments,
    items,
    errors,
    logs,
    advanced: () => now,
    setSendText: (fn) => {
      sendText = fn;
    },
    setSendFile: (fn) => {
      sendFileMd = fn;
    },
  };
}

describe("SendPipeline：长文本自动转 .md", () => {
  it("超过阈值、且是 FINISH：走文件，不发文本", async () => {
    const h = harness({ mdThreshold: 10 });
    await h.pipeline.sendOrdered("u1", "ctx", "0123456789A");
    expect(h.files.map((f) => f.text)).toEqual(["0123456789A"]);
    expect(h.sent).toHaveLength(0);
  });

  it("按 UTF-8 字节算：4 个汉字 12 字节，超过 10 字节阈值就转文件", async () => {
    const h = harness({ mdThreshold: 10 });
    await h.pipeline.sendOrdered("u1", "ctx", "中文中文");
    expect(h.files.map((f) => f.text)).toEqual(["中文中文"]);
    expect(h.sent).toHaveLength(0);
  });

  it("正好等于阈值：仍发文本", async () => {
    const h = harness({ mdThreshold: 10 });
    await h.pipeline.sendOrdered("u1", "ctx", "0123456789");
    expect(h.sent.map((s) => s.text)).toEqual(["0123456789"]);
    expect(h.files).toHaveLength(0);
  });

  it("进度消息（GENERATING）不转文件", async () => {
    const h = harness({ mdThreshold: 5 });
    await h.pipeline.sendOrdered("u1", "ctx", "正在处理中…", MessageState.GENERATING);
    expect(h.sent).toHaveLength(1);
    expect(h.files).toHaveLength(0);
  });

  it("阈值 0 = 关闭", async () => {
    const h = harness({ mdThreshold: 0 });
    await h.pipeline.sendOrdered("u1", "ctx", "x".repeat(100));
    expect(h.sent).toHaveLength(1);
    expect(h.files).toHaveLength(0);
  });

  // .md 发失败**不再回退发原文**：能走到文件路径的正文按定义就超过单条上限（16384 字节），
  // 回退必被 -2 拒，用户两头都拿不到。现在把错误交给调用方（→ holdUndelivered 挂起补发）。
  it("发文件失败：不回退原文，把错误交给调用方的 onError", async () => {
    const h = harness({ mdThreshold: 5 });
    const errs: unknown[] = [];
    h.setSendFile(async () => {
      throw new Error("upload failed");
    });
    await h.pipeline.sendOrdered("u1", "ctx", "0123456789", MessageState.FINISH, undefined, (e) =>
      errs.push(e),
    );
    expect(h.files).toHaveLength(0);
    expect(h.sent).toHaveLength(0); // 没有回退的巨型文本
    expect(errs).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
  });
});

describe("SendPipeline：串行发送与节流", () => {
  it("按入队顺序发送，且两条之间有最小间隔", async () => {
    const h = harness();
    h.pipeline.sendOrdered("u1", "ctx", "一");
    h.pipeline.sendOrdered("u1", "ctx", "二");
    await h.pipeline.sendOrdered("u1", "ctx", "三");
    expect(h.sent.map((s) => s.text)).toEqual(["一", "二", "三"]);
    expect(h.sent.map((s) => s.at)).toEqual([1000, 1100, 1200]);
  });

  it("入队时带上的 runId 会原样传给发送函数", async () => {
    const h = harness();
    await h.pipeline.sendOrdered(
      "u1",
      "ctx",
      "答案",
      MessageState.FINISH,
      undefined,
      undefined,
      "run-1",
    );
    expect(h.sent[0]?.runId).toBe("run-1");
  });

  it("一次发送失败不会卡死后续消息", async () => {
    const h = harness();
    h.setSendText(async (to, ctx, text, state) => {
      if (text === "坏") throw new Error("boom");
      h.sent.push({ to, text, state, ctx, at: h.advanced() });
    });
    await h.pipeline.sendOrdered("u1", "ctx", "坏", MessageState.FINISH, undefined, () => {});
    await h.pipeline.sendOrdered("u1", "ctx", "好");
    expect(h.errors).toHaveLength(1);
    expect(h.sent.map((s) => s.text)).toEqual(["好"]);
  });
});

describe("SendPipeline：连发预算", () => {
  it("sendNotice 先计额度，普通发送不计", async () => {
    const h = harness();
    await h.pipeline.sendOrdered("u1", "ctx", "进度", MessageState.GENERATING);
    expect(h.pipeline.budgetOf("u1").count).toBe(0);
    await h.pipeline.sendNotice("u1", "ctx", "答复");
    expect(h.pipeline.budgetOf("u1").count).toBe(1);
  });

  it("在途发送计入 inflight，落定后归零（用户发消息时据此计算新窗口已占额度）", async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    h.setSendText(async (to, ctx, text, state) => {
      await gate;
      h.sent.push({ to, text, state, ctx, at: h.advanced() });
    });
    const sending = h.pipeline.sendOrdered("u1", "ctx", "在途");
    await Promise.resolve();
    expect(h.pipeline.inflightCount("u1")).toBe(1);
    release();
    await sending;
    expect(h.pipeline.inflightCount("u1")).toBe(0);
  });
});

describe("SendPipeline：旧 token 挂起与补发", () => {
  it("旧 token 和限流的 -2 都挂起；进度提示仍可丢", async () => {
    const h = harness();
    h.setSendText(async () => {
      throw new ParamError("ret=-2");
    });
    await h.pipeline.sendNotice("old", "ctx", "旧 token");
    expect(h.pipeline.pendingCount("old")).toBe(1);

    h.pipeline.markFresh("new");
    await h.pipeline.sendNotice("new", "ctx", "限流");
    expect(h.pipeline.pendingCount("new")).toBe(1);

    await h.pipeline.sendOrdered("new", "ctx", "进度", MessageState.GENERATING, undefined, (e) =>
      h.pipeline.holdUndelivered("new", "进度", e),
    );
    expect(h.pipeline.pendingCount("new")).toBe(1);
  });

  it("新 token 补发受单轮批量与额度双重限制，剩下的留给后续消息", async () => {
    const h = harness();
    for (const t of ["1", "2", "3", "4", "5"])
      h.pipeline.holdUndelivered("u1", t, new ParamError());
    h.pipeline.flushHeldPushes("u1", "new-token");
    await h.pipeline.idle();
    expect(h.sent.map((s) => s.text)).toEqual(["1", "2"]);
    expect(h.sent.every((s) => s.ctx === "new-token")).toBe(true);
    expect(h.pipeline.budgetOf("u1").count).toBe(2);
    expect(h.pipeline.pendingCount("u1")).toBe(3);
  });

  it("留给最终答案的两条额度不够时，一条都不补发", async () => {
    const h = harness();
    h.pipeline.holdUndelivered("u1", "x", new ParamError());
    h.pipeline.budgetOf("u1").count = 8;
    h.pipeline.flushHeldPushes("u1", "new-token");
    await h.pipeline.idle();
    expect(h.sent).toHaveLength(0);
    expect(h.pipeline.pendingCount("u1")).toBe(1);
  });

  it("补发失败重新挂起，试满 3 次后放弃", async () => {
    const h = harness();
    h.setSendText(async () => {
      throw new ParamError("still bad");
    });
    h.pipeline.holdUndelivered("u1", "x", new ParamError());
    for (let i = 0; i < 3; i++) {
      h.pipeline.flushHeldPushes("u1", "new-token");
      await h.pipeline.idle();
    }
    expect(h.pipeline.pendingCount("u1")).toBe(0);
    expect(h.logs.some((l) => l.includes("放弃这条挂起的推送"))).toBe(true);
  });
});

describe("SendPipeline：任务推送让位", () => {
  it("回合结束后还有额度就立刻补发", async () => {
    const h = harness();
    h.pipeline.deferTaskPush("u1", "任务结果");
    h.pipeline.budgetOf("u1").count = 8;
    h.pipeline.flushDeferredTaskPushes("u1", "tok", false);
    await h.pipeline.idle();
    expect(h.sent.map((s) => s.text)).toEqual(["任务结果"]);
    expect(h.pipeline.budgetOf("u1").count).toBe(9);
  });

  it("没有额度或最终答案失败时转挂起，等用户下一条消息", async () => {
    const h = harness();
    h.pipeline.deferTaskPush("u1", "a");
    h.pipeline.deferTaskPush("u1", "b");
    h.pipeline.budgetOf("u1").count = 9;
    h.pipeline.flushDeferredTaskPushes("u1", "tok", false);
    await h.pipeline.idle();
    expect(h.sent.map((s) => s.text)).toEqual(["a"]);
    expect(h.pipeline.pendingCount("u1")).toBe(1);

    h.pipeline.deferTaskPush("u2", "c");
    h.pipeline.flushDeferredTaskPushes("u2", "tok", true);
    expect(h.pipeline.pendingCount("u2")).toBe(1); // 进挂起队列（并落盘），等用户下一条消息补发
    expect(h.pipeline.pendingCount("u2") + h.pipeline.pendingCount("u1")).toBe(2);
  });
});

describe("SendPipeline：文件/视频与结构化进度 item", () => {
  it("文件/视频按文件名与 kind 发送，并与文本共用串行链", async () => {
    const h = harness();
    await h.pipeline.sendFileOrdered("u1", "ctx", Buffer.from("v"), "clip.mp4", "video");
    await h.pipeline.sendOrdered("u1", "ctx", "后一条");
    expect(h.attachments).toEqual([
      { to: "u1", fileName: "clip.mp4", kind: "video", bytes: Buffer.from("v") },
    ]);
    expect(h.sent.map((s) => s.text)).toEqual(["后一条"]);
  });

  it("文件发送失败返回 false 并交给错误处理器", async () => {
    const h = harness({
      sendFile: async () => {
        throw new Error("upload failed");
      },
    });
    await expect(
      h.pipeline.sendFileOrdered("u1", "ctx", Buffer.from("x"), "a.bin", "file"),
    ).resolves.toMatchObject({ ok: false });
    expect(h.errors).toHaveLength(1);
  });

  it("工具 item 以 FINISH 发送（对齐官方实现），返回 true", async () => {
    const states: number[] = [];
    const h = harness({
      sendItem: async (to, _ctx, item, state) => {
        h.items.push({ to, type: item.type, ctx: _ctx });
        states.push(state ?? -1);
      },
    });
    await expect(
      h.pipeline.sendItemOrdered(
        "u1",
        "ctx",
        { type: 11, tool_call_start_item: { tool_name: "read" } },
        "读取文件",
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(h.items).toEqual([{ to: "u1", type: 11, ctx: "ctx" }]);
    expect(states).toEqual([MessageState.FINISH]);
    expect(h.sent).toHaveLength(0);
  });

  it("item 失败时回退为同状态的文本进度；没有回退文本则返回 false", async () => {
    const h = harness({
      sendItem: async () => {
        throw new Error("item unsupported");
      },
    });
    await expect(
      h.pipeline.sendItemOrdered("u1", "ctx", { type: 11 }, "读取文件"),
    ).resolves.toMatchObject({ ok: true });
    expect(h.sent).toEqual([
      { to: "u1", text: "读取文件", state: MessageState.GENERATING, ctx: "ctx", at: 1000 },
    ]);
    expect(h.errors).toHaveLength(0); // 回退成功不算投递失败
    expect(h.logs.some((l) => l.includes("fallback to text"))).toBe(true);

    await expect(h.pipeline.sendItemOrdered("u1", "ctx", { type: 12 })).resolves.toMatchObject({
      ok: false,
    });
    expect(h.sent).toHaveLength(1);
    expect(h.errors).toHaveLength(1);
  });

  it("onFallback 只在 item 失败且回退文本确实发出时触发", async () => {
    const calls: string[] = [];
    const ok = harness();
    await expect(
      ok.pipeline.sendItemOrdered("u1", "ctx", { type: 11 }, "读取文件", () => calls.push("ok")),
    ).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual([]); // item 成功：没有可见文本，不补记账
    expect(ok.items).toHaveLength(1);

    const fallback = harness({
      sendItem: async () => {
        throw new Error("item unsupported");
      },
    });
    await expect(
      fallback.pipeline.sendItemOrdered("u1", "ctx", { type: 11 }, "读取文件", () =>
        calls.push("fallback"),
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(calls).toEqual(["fallback"]);
    expect(fallback.sent).toHaveLength(1);

    const textFail = harness({
      sendItem: async () => {
        throw new Error("item unsupported");
      },
      sendText: async () => {
        throw new Error("text failed");
      },
    });
    await expect(
      textFail.pipeline.sendItemOrdered("u1", "ctx", { type: 11 }, "读取文件", () =>
        calls.push("textFail"),
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(calls).toEqual(["fallback"]); // 文本没发出去，不能记账
    expect(textFail.errors).toHaveLength(1);

    const noText = harness({
      sendItem: async () => {
        throw new Error("item unsupported");
      },
    });
    await expect(
      noText.pipeline.sendItemOrdered("u1", "ctx", { type: 12 }, undefined, () =>
        calls.push("noText"),
      ),
    ).resolves.toMatchObject({ ok: false });
    expect(calls).toEqual(["fallback"]);
    expect(noText.sent).toHaveLength(0);
  });
});

describe("SendPipeline：图片与 .md", () => {
  it("图片发送失败返回 false 并交给错误处理器", async () => {
    const h = harness({
      sendImage: async () => {
        throw new Error("upload failed");
      },
    });
    await expect(h.pipeline.sendImageOrdered("u1", "ctx", Buffer.from("x"))).resolves.toMatchObject(
      { ok: false },
    );
    expect(h.errors).toHaveLength(1);
  });

  it(".md 发送失败不回退原文，只报错（回退必被 -2 拒）", async () => {
    const h = harness();
    h.setSendFile(async () => {
      throw new Error("file failed");
    });
    const errs: unknown[] = [];
    await h.pipeline.sendMdOrdered("u1", "ctx", "长回复", undefined, (e) => errs.push(e));
    expect(h.sent).toHaveLength(0);
    expect(errs).toHaveLength(1);
    expect(h.logs.some((l) => l.includes("不回退原文"))).toBe(true);
  });
});
