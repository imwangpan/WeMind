/**
 * 入站媒体的字节夹具与 item 装配。
 *
 * 形状来自 2026-12-06 用真实账号抓到的报文（图片 + 文件各一条，见
 * `docs/审查与质量记录/实测-iLink服务端行为-2026-12-05.md` §4.2）：
 * - 图片 item 的 `mid_size`/`hd_size` 是**明文**字节数，客户端下载到的是密文（多出 PKCS7 补齐）；
 * - 文件 item 的 `len` 是**字符串**形式的明文大小，`md5` 是**明文** MD5；
 * - `media.full_url` 指向 `…/c2c/download?encrypted_query_param=…`，`aes_key` 是 base64(32 位 hex 串)。
 *
 * 内置夹具让剧本不依赖仓库外的文件；需要真实文件时剧本里写 `file` 路径。
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  InboundFileItem,
  InboundImageItem,
  InboundMediaRef,
  InboundVoiceItem,
  InboundVideoItem,
} from "./fixtures.js";

export type SandboxMediaKind = "image" | "file" | "video" | "voice";

export const MEDIA_KINDS: SandboxMediaKind[] = ["image", "file", "video", "voice"];

export interface MediaBytes {
  bytes: Buffer;
  fileName: string;
}

/** 1×1 PNG：`sniffMime` 认头 89504e47，daemon 会把它当 image/png 交给大脑。 */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wEAg0tE7wAAAABJRU5ErkJggg==";

const DEFAULT_FILE_NAMES: Record<SandboxMediaKind, string> = {
  image: "sandbox.png",
  file: "sandbox.txt",
  video: "sandbox.mp4",
  // 微信语音是 SILK 编码，这里造不出合法 SILK：daemon 会走「SILK→WAV 失败」的降级路径，
  // 正好用来验证附件失败只记账、不拖垮整条消息。
  voice: "sandbox.silk",
};

/** 取一段媒体字节：`file` 给了就读真实文件，否则用内置夹具。 */
export function loadMedia(kind: SandboxMediaKind, file?: string): MediaBytes {
  if (file) {
    const resolved = path.resolve(file);
    return { bytes: fs.readFileSync(resolved), fileName: path.basename(resolved) };
  }
  switch (kind) {
    case "image":
      return { bytes: Buffer.from(PNG_1X1, "base64"), fileName: DEFAULT_FILE_NAMES.image };
    case "file":
      return {
        bytes: Buffer.from(
          "WeMind 演练台夹具：这个文件是假 iLink 服务端伪造的入站文件。\n",
          "utf-8",
        ),
        fileName: DEFAULT_FILE_NAMES.file,
      };
    case "video":
      // 只求「能下载、能落盘」：不伪装真实 mp4 结构，daemon 也不会去解码它。
      return {
        bytes: Buffer.from("sandbox fake mp4 payload", "utf-8"),
        fileName: DEFAULT_FILE_NAMES.video,
      };
    case "voice":
      return {
        bytes: Buffer.from([0x02, 0x23, 0x21, 0x21, 0x00]),
        fileName: DEFAULT_FILE_NAMES.voice,
      };
  }
}

/** 造 CDN 引用：与实测报文一致（748 字符那种长串这里不需要，只要 daemon 能拼/取到 URL）。 */
export function mediaRef(fullUrl: string, param: string, aeskeyHex: string): InboundMediaRef {
  return {
    encrypt_query_param: param,
    aes_key: Buffer.from(aeskeyHex).toString("base64"),
    encrypt_type: 1,
    full_url: fullUrl,
  };
}

export interface MediaItemInput {
  kind: SandboxMediaKind;
  media: MediaBytes;
  ref: InboundMediaRef;
  aeskeyHex: string;
  /** 密文字节数（`video_item.video_size` 用它，实测该字段是密文大小）。 */
  ciphertextSize: number;
  base: { msg_id: string; create_time_ms: number; update_time_ms: number };
}

/** 按媒体类别装配 `item_list` 元素，字段对齐实测报文。 */
export function buildMediaItem(
  input: MediaItemInput,
): InboundImageItem | InboundFileItem | InboundVideoItem | InboundVoiceItem {
  const { kind, media, ref, aeskeyHex, ciphertextSize, base } = input;
  const shared = {
    create_time_ms: base.create_time_ms,
    update_time_ms: base.update_time_ms,
    is_completed: true as const,
    msg_id: base.msg_id,
    button_item_list: [] as [],
    at_bot_username_list: [] as [],
  };
  // 真实报文里文件/视频/语音都没有单独的 aeskey 字段，key 只在 media.aes_key 里（base64）。
  const size = media.bytes.length;
  switch (kind) {
    case "image":
      return {
        ...shared,
        type: 2,
        image_item: {
          aeskey: aeskeyHex,
          media: ref,
          mid_size: size,
          hd_size: size,
          thumb_size: size,
          thumb_height: 1,
          thumb_width: 1,
        },
      };
    case "file":
      return {
        ...shared,
        type: 4,
        file_item: {
          file_name: media.fileName,
          len: String(size),
          md5: createHash("md5").update(media.bytes).digest("hex"),
          media: ref,
        },
      };
    case "video":
      return {
        ...shared,
        type: 5,
        video_item: {
          media: ref,
          video_size: ciphertextSize,
          play_length: 3,
          video_md5: createHash("md5").update(media.bytes).digest("hex"),
          thumb_media: ref,
          thumb_size: size,
          thumb_height: 1,
          thumb_width: 1,
        },
      };
    case "voice":
      return {
        ...shared,
        type: 3,
        voice_item: { media: ref, encode_type: 6, playtime: 2000, sample_rate: 16_000 },
      };
  }
}

/** 随机 16 字节 AES key（hex）：每条媒体的 key 都不同，与真实服务端一致。 */
export function newMediaKey(): string {
  return randomBytes(16).toString("hex");
}

/** 随机 `encrypt_query_param`（真实值约 748 字符，这里只要唯一即可）。 */
export function newQueryParam(): string {
  return randomBytes(24).toString("base64url");
}
