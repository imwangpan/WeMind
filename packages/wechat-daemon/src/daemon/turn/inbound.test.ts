import { describe, expect, it } from "vitest";

import type { InboundAttachment } from "../daemon-routing.js";
import { attachmentMeta, buildInboundSections, normalizeInbound } from "./inbound.js";

describe("inbound 归一与附件元数据", () => {
  it("attachmentMeta 记录消息号、文件名、大小、mime、语音转写和类型", () => {
    const list = [
      { kind: "file", item: { file_name: "报告.PDF", len: "1234" } },
      {
        kind: "voice",
        item: { encode_type: 6, playtime: 3200, text: "语音转写内容" },
      },
      { kind: "image", item: { hd_size: 88 } },
      { kind: "video", item: { video_size: 999, play_length: 12 } },
    ] as InboundAttachment[];
    expect(attachmentMeta(list, "msg-1")).toEqual([
      { kind: "file", messageId: "msg-1", name: "报告.PDF", bytes: 1234, mime: "application/pdf" },
      {
        kind: "voice",
        messageId: "msg-1",
        playtimeMs: 3200,
        mime: "audio/silk",
        transcript: "语音转写内容",
      },
      { kind: "image", messageId: "msg-1", bytes: 88, mime: "image/*" },
      { kind: "video", messageId: "msg-1", bytes: 999, mime: "video/mp4", playtimeMs: 12000 },
    ]);
    expect(attachmentMeta([], "msg-2")).toBeUndefined();
  });

  it("normalizeInbound 只解析一次引用，text 保持用户原话；buildInboundSections 才拼系统片段", () => {
    const msg = normalizeInbound(
      {
        messageId: "m-1",
        text: "帮我看看这个",
        quote: { messageId: "svr-1" },
        notes: ["[附件] a.txt"],
      },
      "u1",
      { resolveQuote: () => "被引用的原文" },
    );
    expect(msg.text).toBe("帮我看看这个");
    expect(msg.quote).toEqual({ messageId: "svr-1", resolved: "被引用的原文" });
    const sections = buildInboundSections([msg]);
    expect(sections.userText).toBe("帮我看看这个");
    expect(sections.injected).toEqual(["[引用消息] 被引用的原文", "[附件] a.txt"]);
  });
});
