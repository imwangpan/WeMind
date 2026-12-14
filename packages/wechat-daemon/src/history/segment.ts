/**
 * 检索用文本的切分与查询表达式组装（纯函数，无 IO）。
 *
 * 为什么中文要按字切：`node:sqlite` 自带的 FTS5 只有 Unicode61 一种可用分词器，中文整句会被当成一个 token，
 * 于是「报错」这种双字词根本搜不到；`trigram` 又要求 ≥3 字符，双字词直接失效（实测见设计文档 §5.4）。
 * 按字切开后每个汉字都是一个 token，查询侧拼成短语就能做到「顺序敏感、双字可搜、零依赖」。
 */

/** 汉字（含扩展 A、兼容区、日文假名）：这些字符之间必须补空格才能被 FTS5 切成独立 token。 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 入库前归一：全角 ASCII 转半角、连续空白折叠成一个空格、去掉零宽字符。 */
export function normalizeForSearch(s: string): string {
  if (!s) return "";
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    // 全角 ASCII（！-～ 对应 0xFF01-0xFF5E）与全角空格
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else if (code === 0x3000) out += " ";
    else if (code === 0x200b || code === 0xfeff) continue;
    else out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * 按字切分：汉字逐字插入空格，其余字符（英文、数字、代码、标点）原样保留。
 * 英文/数字保持整词，是为了让 `orange`、`v24.21.0` 这类仍按整 token 命中。
 */
export function segmentText(s: string): string {
  const norm = normalizeForSearch(s);
  if (!norm) return "";
  let out = "";
  for (const ch of norm) {
    if (CJK.test(ch)) out += `${ch} `;
    else out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/** 关键词里的 FTS5 语法字符：包成短语后仍会惹事的换成空格（直接删会把两个词粘成一个假词）。保留 `*`，它是用户显式的前缀检索意图。 */
const FTS_SPECIAL = /["(){}:^]/g;

export type MatchMode = "phrase" | "near";

export type MatchExpr = {
  mode: MatchMode;
  /** 可直接放进 `chat_fts MATCH ?` 的表达式；关键词为空时为空串。 */
  expr: string;
  /** 参与匹配的词（已按字切分），供测试与提示用。 */
  terms: string[][];
};

/**
 * 把用户输入的关键词组装成 FTS5 表达式。
 *
 * - 默认 `phrase`：每个词（空格分隔）内的字符顺序必须相邻命中，保证「报错」不会命中「错报」。
 * - `fuzzy`（用户勾了模糊、或短语 0 命中后自动降级）：同一串字符改用 `NEAR(..., n)`，允许中间多一个字，
 *   用于「报错了」被敲成「报卡了」这种记错一字的情况；词序仍受位置约束，不会退化成无序匹配。
 */
export function buildMatchExpr(raw: string, opts: { fuzzy?: boolean } = {}): MatchExpr {
  const cleaned = normalizeForSearch(raw).replace(FTS_SPECIAL, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return { mode: "phrase", expr: "", terms: [] };
  // 超长查询截断：FTS5 表达式过长会显著变慢，而用户不会真去搜 200 字。
  const words = cleaned
    .split(" ")
    .filter(Boolean)
    .map((w) => w.slice(0, 64));
  const terms: string[][] = [];
  const parts: string[] = [];
  const fuzzy = opts.fuzzy === true;
  for (const word of words) {
    // 前缀检索（用户显式输入 `nod*`）：保留星号语义，其余字符照常吃。
    const prefix = word.endsWith("*");
    const body = prefix ? word.slice(0, -1) : word;
    const tokens = segmentText(body).split(" ").filter(Boolean);
    if (tokens.length === 0) continue;
    terms.push(tokens);
    if (fuzzy && tokens.length > 1) {
      // 距离取词长：中间允许出现「多打/漏打」的一个字符。
      parts.push(
        `NEAR(${tokens.map((t) => `"${t}"`).join(" ")}${prefix ? "*" : ""}, ${tokens.length})`,
      );
    } else {
      parts.push(`"${tokens.join(" ")}"${prefix ? "*" : ""}`);
    }
  }
  if (parts.length === 0) return { mode: "phrase", expr: "", terms: [] };
  return { mode: fuzzy ? "near" : "phrase", expr: parts.join(" AND "), terms };
}

/**
 * 最后兜底用的 LIKE 模式：仅当日志窗口很短（≤7 天）且 FTS 表达式无法使用时才允许调用。
 * 字符间插 `%` 让「报错」也能在「今天报错了」里命中。
 */
export function likePattern(raw: string): string {
  // 中文逐字插 `%`（「报错」也要能命中「今天报错了」）；英文/数字整词保留，
  // 否则 `error` 会被拆成 e%r%r%o%r，在长日志里误命中且扫得更慢。
  const parts: string[] = [];
  for (const token of normalizeForSearch(raw).split(/\s+/)) {
    if (!token) continue;
    if (/^[a-z0-9_.@/-]{3,}$/i.test(token)) {
      parts.push(token);
      continue;
    }
    for (const ch of token.replace(/[%_]/g, "")) {
      if (ch.trim() !== "") parts.push(ch);
    }
  }
  if (parts.length === 0) return "";
  return `%${parts.join("%")}%`;
}

/** 常见密钥前缀：命中即掩码。只堵「明显是密钥」的形态，不强求脱敏全文（记录仍是本机明文）。 */
const SECRET_PATTERNS: Array<{
  re: RegExp;
  mask: (m: RegExpMatchArray) => string;
}> = [
  { re: /\b(sk-[A-Za-z0-9_-]{12,})/g, mask: (m) => `${m[1].slice(0, 3)}***` },
  {
    re: /\b(gh[pousr]_[A-Za-z0-9]{16,})/g,
    mask: (m) => `${m[1].slice(0, 4)}***`,
  },
  {
    re: /\b(xox[baprs]-[A-Za-z0-9-]{10,})/g,
    mask: (m) => `${m[1].slice(0, 4)}***`,
  },
  { re: /\b(AKIA[0-9A-Z]{16})\b/g, mask: (m) => `${m[1].slice(0, 4)}***` },
  { re: /\b(Bearer\s+)([A-Za-z0-9._-]{12,})/g, mask: (m) => `${m[1]}***` },
];

/** 入库前的密钥前缀屏蔽。是「降低误留风险」的减法，不是完整脱敏。 */
export function redactSecrets(s: string): string {
  if (!s) return s;
  let out = s;
  for (const { re, mask } of SECRET_PATTERNS)
    out = out.replace(re, (...args) => mask(args as RegExpMatchArray));
  return out;
}
