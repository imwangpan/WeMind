/**
 * 微信客户端对 Markdown 的渲染有几处已知坑，出站前在这里统一规避：
 *
 * 1. 列表项下的缩进续行（尤其是续行里带行内代码）会让客户端把后面的列表/代码错位，
 *    甚至丢掉整行和行内代码内容。处理方式是把非列表标记的缩进续行并回上一条列表项。
 * 2. 代码外的裸 `<` 会让客户端吞掉该行余下内容和后面的粗体标记，统一换成全角 `＜`；
 *    但保留 Markdown autolink（如 `<https://...>`）和代码内容里的 `<`。
 *
 * 围栏代码块、顶级 4 空格缩进代码块和行内代码内的内容保持原样；函数是幂等的，重试/补发可以重复调用。
 */
type FenceState = {
  char: "`" | "~";
  length: number;
  /** 围栏是否属于列表项；关闭围栏后恢复列表状态。 */
  inList: boolean;
};

type InlineCodeState = { run: number } | null;

export function sanitizeWechatMarkdown(text: string): string {
  if (!text) return text;

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const out: string[] = [];

  let fence: FenceState | null = null;
  let listOpen = false;
  // 当前列表项所在 out 行下标；续行并到这一行。null 表示空行后/围栏后不能并。
  let joinableIndex: number | null = null;
  let inlineCode: InlineCodeState = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];

    if (fence) {
      out.push(line);
      const close = fenceCloser(line, fence.char, fence.length);
      if (close) {
        listOpen = fence.inList;
        fence = null;
        joinableIndex = null;
      }
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (line.trim() === "") {
      out.push("");
      joinableIndex = null;
      inlineCode = null;
      continue;
    }

    // 顶级缩进代码块（4 空格）必须最先判断，否则代码里的列表符号/围栏会被误解析。
    if (!listOpen && indent >= 4) {
      out.push(line);
      joinableIndex = null;
      inlineCode = null;
      continue;
    }

    const canSpanAhead = (run: number) => hasClosingInlineCodeAhead(lines, idx, run, listOpen);

    const listFence = sameLineListFence(line);
    if (listFence) {
      out.push(line);
      fence = { ...listFence, inList: true };
      listOpen = true;
      joinableIndex = null;
      inlineCode = null;
      continue;
    }

    const opening = fenceOpener(line);
    if (opening) {
      const inList: boolean = listOpen && indent > 0;
      out.push(line);
      fence = { ...opening, inList };
      listOpen = inList;
      joinableIndex = null;
      inlineCode = null;
      continue;
    }

    if (isListMarker(trimmed)) {
      const result = sanitizeInline(line, null, canSpanAhead);
      out.push(result.text);
      inlineCode = result.state;
      listOpen = true;
      joinableIndex = out.length - 1;
      continue;
    }

    if (listOpen && indent > 0) {
      const result = sanitizeInline(trimmed, inlineCode, canSpanAhead);
      inlineCode = result.state;
      if (joinableIndex !== null) {
        out[joinableIndex] += ` ${result.text}`;
      } else {
        // 空行/围栏之后的缩进续行：去掉缩进变成顶级段落，避免再次触发列表下的缩进段落。
        // 围栏后的续行不能并回围栏前的列表项行，否则文字会跨代码块移动。
        out.push(result.text);
      }
      continue;
    }

    if (indent === 0) {
      listOpen = false;
      joinableIndex = null;
    }
    const result = sanitizeInline(line, inlineCode, canSpanAhead);
    out.push(result.text);
    inlineCode = result.state;
  }

  return out.join(eol);
}

function fenceOpener(line: string): { char: "`" | "~"; length: number } | null {
  const m = /^\s*(`{3,}|~{3,})/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const char = marker[0] as "`" | "~";
  // CommonMark：反引号围栏的 info string 不能包含反引号。
  if (char === "`" && line.slice(m[0].length).includes("`")) return null;
  return { char, length: marker.length };
}

/** 列表项同行开围栏（如 `- ```ts`），不能让后面的闭合围栏被误当成新的开启围栏。 */
function sameLineListFence(line: string): { char: "`" | "~"; length: number } | null {
  const m = /^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const rest = m[2];
  const char = marker[0] as "`" | "~";
  if (char === "`" && rest.includes("`")) return null;
  return { char, length: marker.length };
}

function fenceCloser(line: string, char: "`" | "~", minLength: number): boolean {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1][0] === char && m[1].length >= minLength;
}

function isListMarker(trimmed: string): boolean {
  return /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(trimmed);
}

type InlineResult = { text: string; state: InlineCodeState };

/** 保留行内代码、autolink 内容原样，只处理代码外的裸 `<` 与转义反引号。 */
function sanitizeInline(
  line: string,
  initial: InlineCodeState,
  canSpanAhead: (run: number) => boolean,
): InlineResult {
  let out = "";
  let i = 0;
  let state = initial;

  if (state) {
    const close = findClosingBackticks(line, 0, state.run);
    if (close === -1) return { text: line, state };
    out += line.slice(0, close + state.run);
    i = close + state.run;
    state = null;
  }

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\") {
      const next = line[i + 1];
      if (next === "`" || next === "\\") {
        out += ch + next;
        i += 2;
        continue;
      }
      if (next === "<") {
        // 转义的小于号按字面量处理，避免留下多余反斜杠。
        out += "＜";
        i += 2;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (line[i + run] === "`") run++;
      const close = findClosingBackticks(line, i + run, run);
      if (close !== -1) {
        out += line.slice(i, close + run);
        i = close + run;
        continue;
      }
      if (canSpanAhead(run)) {
        out += line.slice(i);
        return { text: out, state: { run } };
      }
      out += line.slice(i, i + run);
      i += run;
      continue;
    }

    if (ch === "<") {
      const autolink = matchAutolink(line.slice(i));
      if (autolink) {
        out += autolink;
        i += autolink.length;
        continue;
      }
      out += "＜";
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return { text: out, state };
}

const AUTOLINK_URI = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/;
const AUTOLINK_EMAIL =
  /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*>/;

function matchAutolink(text: string): string | null {
  const m = AUTOLINK_URI.exec(text) ?? AUTOLINK_EMAIL.exec(text);
  return m ? m[0] : null;
}

function findClosingBackticks(line: string, from: number, length: number): number {
  let i = from;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let run = 1;
    while (line[i + run] === "`") run++;
    if (run === length) return i;
    i += run;
  }
  return -1;
}

function hasClosingInlineCodeAhead(
  lines: string[],
  idx: number,
  run: number,
  listOpen: boolean,
): boolean {
  for (let j = idx + 1; j < lines.length; j++) {
    const line = lines[j];
    if (line.trim() === "") return false;
    const indent = line.length - line.trimStart().length;
    if (!listOpen && indent >= 4) return false;
    if (fenceOpener(line)) return false;
    if (isListMarker(line.trim())) return false;
    if (findClosingBackticks(line, 0, run) !== -1) return true;
  }
  return false;
}
