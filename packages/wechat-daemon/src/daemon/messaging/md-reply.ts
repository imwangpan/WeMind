/**
 * 长回复转 Markdown 文件：超过阈值的回复正文，作为 .md 文件发送（一条消息），比拆成多条文本更不易触发 iLink 连续发送上限、且阅读体验完整。
 * 文件名由内容生成一个合适的标题。
 */

/**
 * 超过此**字节数**（UTF-8）的回复转 .md 文件发送。可用 `WECHAT_REPLY_FILE_THRESHOLD` 覆盖（`0`/负数 = 关闭）。
 *
 * 单位用字节而不是字符：iLink 服务端按 UTF-8 字节算单条文本上限。实测（2026-12-09）16170 字节通过、16770 被拒（`-2 prepare failed`），
 * 即上限是 16384 字节 = 16 KiB；中文一个字 3 字节，纯英文 1 字节。默认 15000 留 1.3 KB 余量。
 */
export const LONG_REPLY_THRESHOLD = Number(process.env.WECHAT_REPLY_FILE_THRESHOLD) || 15000;

/** 文本的 UTF-8 字节数（阈值判定统一用它，避免中文按字数算超标）。 */
export function replyBytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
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
 */
export function buildMdReply(text: string): { fileName: string; data: Buffer } {
  const title = generateTitle(text);
  const body = /^\s*#/.test(text) ? text : `# ${title}\n\n${text}`;
  return { fileName: `${title}.md`, data: Buffer.from(body, "utf-8") };
}
