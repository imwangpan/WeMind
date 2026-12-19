import { describe, expect, it, vi } from "vitest";

import type { SendPipeline, SendResult } from "../messaging/send-pipeline.js";
import { DeliveryService } from "./delivery.js";

function makePipeline(overrides: Record<string, unknown> = {}) {
  const pipeline = {
    sendOrdered: vi.fn(async (_to, _ctx, text: string) => ({
      ok: true,
      messageId: "text-1",
      sentText: text,
      kind: "text",
    })),
    sendMdOrdered: vi.fn(async (_to, _ctx, text: string) => ({
      ok: true,
      messageId: "md-1",
      sentText: text,
      kind: "md",
    })),
    sendImageOrdered: vi.fn(async () => ({ ok: true, messageId: "img-1", kind: "image" })),
    sendFileOrdered: vi.fn(async () => ({ ok: true, messageId: "file-1", kind: "file" })),
    sendItemOrdered: vi.fn(async () => ({ ok: true, messageId: "item-1", kind: "item" })),
    sendNotice: vi.fn(async () => ({ ok: true, messageId: "notice-1", kind: "text" })),
    ...overrides,
  };
  return pipeline as typeof pipeline & SendPipeline;
}

function setup(overrides: Record<string, unknown> = {}) {
  const pipeline = makePipeline(overrides);
  const refs = { addMessageRef: vi.fn() };
  const delivery = new DeliveryService({
    pipeline,
    refs: refs as never,
    now: () => 1234,
  });
  return { pipeline, refs, delivery };
}

describe("DeliveryService", () => {
  it("发送文本返回回执并按 messageId 登记 out 引用（带 turnId）", async () => {
    const { delivery, refs, pipeline } = setup();
    const receipt = await delivery.sendText(
      { to: "u1", ctx: "ctx", userId: "u1", turnId: 7 },
      "你好",
    );
    expect(receipt).toEqual({
      ok: true,
      messageId: "text-1",
      kind: "text",
      body: "你好",
      media: undefined,
      error: undefined,
      sentAt: 1234,
    });
    expect(pipeline.sendOrdered).toHaveBeenCalledWith(
      "u1",
      "ctx",
      "你好",
      expect.any(Number),
      undefined,
      undefined,
      undefined,
    );
    expect(refs.addMessageRef).toHaveBeenCalledWith(7, {
      messageId: "text-1",
      direction: "out",
      userId: "u1",
      body: "你好",
      media: undefined,
      createdAt: 1234,
    });
  });

  it("回合外通知（无 turnId）登记 turnId=null；失败回执不登记", async () => {
    const { delivery, refs } = setup();
    await delivery.sendText({ to: "u1", userId: "u1" }, "通知");
    expect(refs.addMessageRef).toHaveBeenLastCalledWith(
      null,
      expect.objectContaining({ messageId: "text-1" }),
    );

    const failing = setup({
      sendOrdered: vi.fn(async (): Promise<SendResult> => ({
        ok: false,
        error: new Error("boom"),
      })),
    });
    const receipt = await failing.delivery.sendText({ to: "u1", userId: "u1" }, "失败");
    expect(receipt).toMatchObject({ ok: false, error: "Error: boom", kind: "text" });
    expect(failing.refs.addMessageRef).not.toHaveBeenCalled();
  });

  it("长文 .md 回执保留完整正文并按 md 登记", async () => {
    const { delivery, refs, pipeline } = setup();
    const receipt = await delivery.sendMarkdown({ to: "u1", userId: "u1", turnId: 1 }, "长文");
    expect(pipeline.sendMdOrdered).toHaveBeenCalledWith(
      "u1",
      undefined,
      "长文",
      undefined,
      undefined,
    );
    expect(receipt).toMatchObject({ ok: true, messageId: "md-1", kind: "md", body: "长文" });
    expect(refs.addMessageRef).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ messageId: "md-1", body: "长文" }),
    );
  });

  it("媒体引用入库剥离 Buffer 字节；长文回执带 markdown 元数据", async () => {
    const { delivery, refs } = setup();
    await delivery.sendFile(
      { to: "u1", userId: "u1", turnId: 3 },
      { kind: "file", name: "a.bin", data: Buffer.from("hello"), mime: "text/plain" },
    );
    expect(refs.addMessageRef).toHaveBeenCalledWith(
      3,
      expect.objectContaining({
        media: { kind: "file", name: "a.bin", mime: "text/plain", size: 5 },
      }),
    );
    expect(JSON.stringify(refs.addMessageRef.mock.calls)).not.toContain("Buffer");

    const md = await delivery.sendText({ to: "u1", userId: "u1", turnId: 3 }, "长文正文", {
      state: 2,
    });
    // 测试 pipeline 返回 text；md 路径由 sendMarkdown 覆盖
    expect(md.kind).toBe("text");
    await delivery.sendMarkdown({ to: "u1", userId: "u1", turnId: 3 }, "长文正文");
    expect(refs.addMessageRef).toHaveBeenLastCalledWith(
      3,
      expect.objectContaining({
        media: { kind: "markdown", size: Buffer.byteLength("长文正文", "utf8") },
      }),
    );
  });

  it("图片/文件/视频/item 各自映射回执 kind 与 media", async () => {
    const { delivery, refs, pipeline } = setup();
    const img = await delivery.sendImage({ to: "u1", userId: "u1" }, Buffer.from("i"));
    expect(img).toMatchObject({
      ok: true,
      messageId: "img-1",
      kind: "image",
      media: { kind: "image" },
    });

    const video = { kind: "video" as const, name: "a.mp4", data: Buffer.from("v") };
    const file = await delivery.sendFile({ to: "u1", userId: "u1" }, video);
    expect(pipeline.sendFileOrdered).toHaveBeenCalledWith(
      "u1",
      undefined,
      video.data,
      "a.mp4",
      "video",
    );
    expect(file).toMatchObject({ ok: true, messageId: "file-1", kind: "file", media: video });

    const item = await delivery.sendItem({ to: "u1", userId: "u1" }, { type: 11 });
    expect(item).toMatchObject({ ok: true, messageId: "item-1", kind: "item" });
    expect(refs.addMessageRef).toHaveBeenCalledTimes(3);
  });

  it("敏感图片即使敏感放行窗口开着也不发送、不进待补发", async () => {
    const pipeline = makePipeline({ budgetOf: vi.fn(() => ({ count: 0 })) });
    const rememberPending = vi.fn();
    const delivery = new DeliveryService({
      pipeline,
      refs: { addMessageRef: vi.fn() } as never,
      sensitiveAllow: { active: () => true, rememberPending },
      now: () => 1234,
    });
    const result = await delivery.sendReplyMedia(
      { to: "u1", ctx: "ctx", userId: "u1", turnId: 5 },
      "正文",
      {},
      [
        {
          sourceKey: "C:\\secret\\.env.png",
          kind: "image",
          name: ".env.png",
          size: 3,
          data: Buffer.from("abc"),
        },
      ],
    );
    expect(result.mediaCount).toBe(0);
    expect(pipeline.sendImageOrdered).not.toHaveBeenCalled();
    expect(rememberPending).not.toHaveBeenCalled();
    expect(result.sentText).toContain("敏感");
  });

  it("文件无内容时不发请求、返回失败回执", async () => {
    const { delivery, pipeline, refs } = setup();
    const receipt = await delivery.sendFile(
      { to: "u1", userId: "u1" },
      { kind: "file", name: "a.bin" },
    );
    expect(receipt.ok).toBe(false);
    expect(pipeline.sendFileOrdered).not.toHaveBeenCalled();
    expect(refs.addMessageRef).not.toHaveBeenCalled();
  });
});
