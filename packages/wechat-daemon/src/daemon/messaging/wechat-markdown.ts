/**
 * 微信客户端对 Markdown 的渲染有几处已知坑，出站前在这里统一规避：
 *
 * 1. 列表项下的缩进续行（尤其是续行里带行内代码）会让客户端把后面的列表/代码错位，
 *    甚至丢掉整行和行内代码内容。处理方式是把非列表标记的缩进续行并回上一条列表项。
 * 2. 代码外的裸 `<` 会让客户端吞掉该行余下内容和后面的粗体标记，统一换成全角 `＜`。
 *
 * 围栏代码块和行内代码内的内容保持原样；函数是幂等的，重试/补发可以重复调用。
 */
export function sanitizeWechatMarkdown(text: string): string {
  if (!text) return text;

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const out: string[] = [];

  let fence: { char: "`" | "~"; length: number } | null = null;
  let listOpen = false;
  // 当前列表项所在 out 行下标；续行并到这一行。null 表示空行后/围栏后不能并。
  let joinableIndex: number | null = null;

  for (const line of lines) {
    if (fence) {
      out.push(line);
      const close = fenceCloser(line, fence.char, fence.length);
      if (close) {
        fence = null;
        listOpen = false;
        joinableIndex = null;
      }
      continue;
    }

    const opening = fenceOpener(line);
    if (opening) {
      out.push(line);
      fence = opening;
      listOpen = false;
      joinableIndex = null;
      continue;
    }

    if (line.trim() === "") {
      out.push("");
      joinableIndex = null;
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (isListMarker(trimmed)) {
      out.push(sanitizeInline(line));
      listOpen = true;
      joinableIndex = out.length - 1;
      continue;
    }

    if (listOpen && indent > 0) {
      const safe = sanitizeInline(trimmed);
      if (joinableIndex !== null) {
        out[joinableIndex] += ` ${safe}`;
      } else {
        // 空行之后的缩进续行：去掉缩进变成顶级段落，避免再次触发列表下的缩进段落。
        out.push(safe);
      }
      continue;
    }

    if (!listOpen && indent >= 4) {
      // 顶级缩进代码块（4 空格）按代码处理，不改内容。
      out.push(line);
      joinableIndex = null;
      continue;
    }

    if (indent === 0) {
      listOpen = false;
      joinableIndex = null;
    }
    out.push(sanitizeInline(line));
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

function fenceCloser(line: string, char: "`" | "~", minLength: number): boolean {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1][0] === char && m[1].length >= minLength;
}

function isListMarker(trimmed: string): boolean {
  return /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.test(trimmed);
}

/** 保留行内代码内容原样，只处理代码外的裸 `<`。 */
function sanitizeInline(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let run = 1;
      while (line[i + run] === "`") run++;
      const close = findClosingBackticks(line, i + run, run);
      if (close !== -1) {
        out += line.slice(i, close + run);
        i = close + run;
        continue;
      }
      out += line.slice(i, i + run);
      i += run;
      continue;
    }
    if (line[i] === "<") {
      out += "＜";
      i++;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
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
