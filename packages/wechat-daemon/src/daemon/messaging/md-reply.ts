/**
 * 长回复转 Markdown 文件：超过阈值的回复正文，作为 .md 文件发送（一条消息），比拆成多条文本更不易触发 iLink 连续发送上限、且阅读体验完整。
 * 文件名由内容生成一个合适的标题。
 */

/**
 * 超过此**字节数**（UTF-8）的回复转 .md 文件发送。可用 `WECHAT_REPLY_FILE_THRESHOLD` 覆盖（`0`/负数 = 关闭）。
 *
 * 单位用字节，跟服务端判定口径一致：iLink 单条文本上限实测 16384 字节（16 KiB，2026-12-09：16170 通过、16770 被拒 `-2`）。
 * 默认 7500 = 按 2500 个字符估的字节数（中文与中文标点各 3 字节，2500 × 3），离上限留一倍余量。
 */
export const LONG_REPLY_THRESHOLD = Number(process.env.WECHAT_REPLY_FILE_THRESHOLD) || 7500;

/**
 * 文本的 UTF-8 字节数（阈值判定统一用它，避免中文按字数算超标）。
 */
export function replyBytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** 服务端单条文本上限（实测口径）：超了就一定被 `-2` 拒。 */
export const MAX_TEXT_BYTES = 16384;

/** 把 UTF-8 文本硬截到 `limit` 字节以内（不切开多字节字符，尾部补一句省略说明）。 */
export function truncateToBytes(
  text: string,
  limit: number,
  note = "…（内容过长，已截断）",
): string {
  if (replyBytes(text) <= limit) return text;
  const noteBytes = replyBytes(note);
  const budget = Math.max(0, limit - noteBytes);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (replyBytes(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  // 截在代理对中间会拆出孤立字符：回退到完整码位边界
  let cut = text.slice(0, lo);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut + note;
}

const ILLEGAL_FILENAME = /[\\/:*?"<>|\r\n\t]/g;

/** 由内容生成一个合适的标题：取首个 Markdown 标题或首个非空行，清洗为合法文件名片段。 */
export function generateTitle(text: string): string {
  let first = "";
  for (const ln of text.split(/\r?\n/)) {
    const t = ln.trim();
    if (t) {
      first = t;
      break;
    }
  }
  // 去掉行首的 Markdown 标记（标题井号、列表符、有序号）
  first = first
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/[*_`~]/g, "");
  first = first.replace(ILLEGAL_FILENAME, " ").replace(/\s+/g, " ").trim();
  if (first.length > 40) first = first.slice(0, 40).trim();
  return first || "回复";
}

/**
 * 构造长回复的 md 文件（不写入磁盘，直接内存 buffer）。
 * 若正文未以 Markdown 标题开头，则前置一个由内容生成的 H1，便于打开后阅读。
 *
 * 注意：判定阈值用的是**正文**的字节数，而实际发出去的是加了标题的 `body`（标题最多约 150 字节）。
 * 默认 7500 对上限 16384 有一倍余量，碰不到；但阈值可配（`WECHAT_REPLY_FILE_THRESHOLD`），
 * 配到 16000 以上时标题就会把整体推出上限，所以这里对最终 `data` 兜底截一次。
 */
export function buildMdReply(text: string): { fileName: string; data: Buffer } {
  const title = generateTitle(text);
  const body = /^\s*#/.test(text) ? text : `# ${title}\n\n${text}`;
  const data = Buffer.from(
    truncateToBytes(body, MAX_TEXT_BYTES, "\n\n…（文件内容超长，已截断）"),
    "utf-8",
  );
  return { fileName: `${title}.md`, data };
}
