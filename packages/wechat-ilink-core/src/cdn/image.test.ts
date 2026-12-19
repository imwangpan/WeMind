import { afterEach, describe, expect, it, vi } from "vitest";

import type { ImageItem } from "../api/types.js";
import {
  resolveKey,
  aesEcbPaddedSize,
  encryptAesEcb,
  decryptAesEcb,
  classifyMediaByName,
  downloadImage,
  sendImage,
  sendFile,
  MAX_INCOMING_IMAGE_BYTES,
  readBodyWithLimit,
} from "./image.js";

const HEX32 = "00112233445566778899aabbccddeeff"; // 32 hex chars = 16 bytes

afterEach(() => vi.unstubAllGlobals());

function img(o: {
  aeskey?: string;
  media?: { aes_key?: string; full_url?: string; encrypt_query_param?: string };
}): ImageItem {
  return o as unknown as ImageItem;
}

describe("resolveKey", () => {
  it("aeskey 为 32 位 hex → 解析成 16 字节", () => {
    const key = resolveKey(img({ aeskey: HEX32 }));
    expect(key).not.toBeNull();
    expect(key?.length).toBe(16);
    expect(key?.toString("hex")).toBe(HEX32);
  });

  it("media.aes_key 为 16 原始字节的 base64 → 直接用", () => {
    const raw = Buffer.from("0123456789abcdef", "utf-8"); // 16 bytes
    const key = resolveKey(img({ media: { aes_key: raw.toString("base64") } }));
    expect(key?.length).toBe(16);
    expect(key?.equals(raw)).toBe(true);
  });

  it("media.aes_key 为 base64(hex 字符串) → 当作 hex 再解析成 16 字节", () => {
    const b64 = Buffer.from(HEX32, "utf-8").toString("base64"); // decoded 是 32 字节的 hex ascii
    const key = resolveKey(img({ media: { aes_key: b64 } }));
    expect(key?.length).toBe(16);
    expect(key?.toString("hex")).toBe(HEX32);
  });

  it("aeskey 优先于 media.aes_key", () => {
    const allF = "ffffffffffffffffffffffffffffffff";
    const key = resolveKey(img({ aeskey: allF, media: { aes_key: "garbage" } }));
    expect(key?.toString("hex")).toBe(allF);
  });

  it("缺失或非法 → null", () => {
    expect(resolveKey(img({}))).toBeNull();
    expect(resolveKey(img({ aeskey: "tooshort" }))).toBeNull();
    // decoded 长度既非 16 也非 32
    const weird = Buffer.from("abc", "utf-8").toString("base64");
    expect(resolveKey(img({ media: { aes_key: weird } }))).toBeNull();
  });
});

describe("downloadImage（复用通用媒体下载）", () => {
  it("按图片上限 20MB 与 20s 超时下载并解密", async () => {
    const key = Buffer.from(HEX32, "hex");
    const plain = Buffer.from("hello image", "utf-8");
    const cipher = encryptAesEcb(plain, key);
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(cipher), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      const got = await downloadImage(
        img({ media: { full_url: "https://cdn/img", aes_key: key.toString("base64") } }),
      );
      expect(got.equals(plain)).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(timeoutSpy).toHaveBeenCalledWith(20000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("缺少 URL / key 时保留原错误信息", async () => {
    await expect(downloadImage(img({}))).rejects.toThrow("image: 无 full_url/encrypt_query_param");
    await expect(downloadImage(img({ media: { full_url: "https://cdn/img" } }))).rejects.toThrow(
      "image: 无法解析 aes key",
    );
  });

  it("超过图片上限 20MB 时拒绝", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(Buffer.from("x"), {
            status: 200,
            headers: { "content-length": String(MAX_INCOMING_IMAGE_BYTES + 1) },
          }),
      ),
    );
    await expect(
      downloadImage(img({ aeskey: HEX32, media: { full_url: "https://cdn/img" } })),
    ).rejects.toThrow(/image: CDN 图片过大/);
  });

  it("流式响应体超过 20MB 时也拒绝（content-length 缺失或撒谎）", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < 20) {
          controller.enqueue(chunk);
          sent += 1;
        } else if (sent === 20) {
          controller.enqueue(new Uint8Array([1]));
          sent += 1;
        } else {
          controller.close();
        }
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200 })),
    );
    await expect(
      downloadImage(img({ aeskey: HEX32, media: { full_url: "https://cdn/img" } })),
    ).rejects.toThrow(/image: CDN 图片过大 20971521/);
  });
});

describe("aesEcbPaddedSize (PKCS7 补齐到 16 边界)", () => {
  it.each([
    [0, 16],
    [1, 16],
    [15, 16],
    [16, 32],
    [17, 32],
    [31, 32],
    [32, 48],
  ])("明文 %i 字节 → 密文 %i 字节", (input, expected) => {
    expect(aesEcbPaddedSize(input)).toBe(expected);
  });
});

describe("encryptAesEcb / decryptAesEcb 往返", () => {
  it("各长度明文加密后能原样解密，且密文大小符合 PKCS7", () => {
    const key = Buffer.from("0123456789abcdef", "utf-8"); // 16 bytes
    for (const len of [0, 1, 15, 16, 17, 100, 256]) {
      const plain = Buffer.alloc(len);
      for (let i = 0; i < len; i++) plain[i] = (i * 31 + 7) & 0xff;
      const enc = encryptAesEcb(plain, key);
      expect(enc.length).toBe(aesEcbPaddedSize(len));
      const dec = decryptAesEcb(enc, key);
      expect(dec.equals(plain)).toBe(true);
    }
  });
});

describe("readBodyWithLimit（超大响应不整个读进内存）", () => {
  it("超过上限立即取消，不继续读", async () => {
    let cancelled = false;
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array([1, 2, 3]));
        if (pulls >= 10) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBodyWithLimit(stream, 5)).rejects.toThrow(/过大/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });

  it("未超限时拼成完整 Buffer", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3]));
        controller.close();
      },
    });
    expect([...(await readBodyWithLimit(stream, 10))]).toEqual([1, 2, 3]);
  });

  it("没有响应体 → 空 Buffer", async () => {
    expect((await readBodyWithLimit(null, 10)).length).toBe(0);
  });
});

describe("sendImage / sendFile 回执", () => {
  function mediaFetch() {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("getuploadurl"))
        return new Response(
          JSON.stringify({ ret: 0, upload_full_url: "https://cdn.example/upload" }),
          { status: 200 },
        );
      if (url === "https://cdn.example/upload")
        return new Response(null, {
          status: 200,
          headers: { "x-encrypted-param": "download-param" },
        });
      if (url.includes("sendmessage"))
        return new Response(JSON.stringify({ ret: 0, message_id: 123456 }), { status: 200 });
      throw new Error(`unexpected url ${url}`);
    });
  }

  it("sendImage 返回服务端 message_id", async () => {
    vi.stubGlobal("fetch", mediaFetch());
    await expect(
      sendImage({
        baseUrl: "https://ilink.example",
        token: "t",
        to: "u1",
        image: Buffer.from("png"),
        contextToken: "ctx",
      }),
    ).resolves.toEqual({ messageId: "123456" });
  });

  it("sendFile 返回服务端 message_id", async () => {
    vi.stubGlobal("fetch", mediaFetch());
    await expect(
      sendFile({
        baseUrl: "https://ilink.example",
        token: "t",
        to: "u1",
        data: Buffer.from("hello"),
        fileName: "a.txt",
        contextToken: "ctx",
      }),
    ).resolves.toEqual({ messageId: "123456" });
  });
});

describe("classifyMediaByName", () => {
  it("图片扩展名（大小写无关）", () => {
    for (const n of ["a.png", "x.JPG", "y.jpeg", "z.gif", "w.webp", "b.bmp"])
      expect(classifyMediaByName(n)).toBe("image");
  });
  it("视频扩展名", () => {
    for (const n of ["a.mp4", "b.MOV", "c.webm", "d.mkv", "e.avi"])
      expect(classifyMediaByName(n)).toBe("video");
  });
  it("其它一律按文件", () => {
    for (const n of ["a.txt", "b.pdf", "noext", "c.zip", "x."])
      expect(classifyMediaByName(n)).toBe("file");
  });
});
