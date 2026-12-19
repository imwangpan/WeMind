import { describe, expect, it } from "vitest";
import { sanitizeWechatMarkdown } from "./wechat-markdown.js";

describe("sanitizeWechatMarkdown", () => {
  it("把列表项下的缩进续行并回列表项，保留全部行内代码和缺失行的文本", () => {
    const input = [
      "以下这些只是示例说明，不照抄：",
      "1. 改前看清单 `docs/设计文档/daemon-index拆分设计.md`。",
      "- `scripts/ensure-safe-output.mjs` 的 `assertSafeOutput()` 检测到这种情况，会直接报：",
      "  `拒绝直接构建到 dist：检测到 WeMind 仍在从该目录运行……构建会清空/覆盖运行中的文件并让服务崩溃。`",
      "  所以今天 `verify` 在 `build` 这一步就停了，后面的检查没有继续跑。",
      "",
      "结论：不是没法全跑，是 **该跑哪些本来就不由脚本决定**，而是由上面这份清单和各命令自己的覆盖范围决定：`verify:code` 不跑文档检查，`verify:docs` 不跑代码检查，`wemind rebuild` 只构建 dist 不跑测试。",
    ].join("\n");

    const output = sanitizeWechatMarkdown(input);
    const lines = output.split("\n");

    expect(lines[2]).toBe(
      "- `scripts/ensure-safe-output.mjs` 的 `assertSafeOutput()` 检测到这种情况，会直接报： " +
        "`拒绝直接构建到 dist：检测到 WeMind 仍在从该目录运行……构建会清空/覆盖运行中的文件并让服务崩溃。` " +
        "所以今天 `verify` 在 `build` 这一步就停了，后面的检查没有继续跑。",
    );
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain("`verify:code`");
    expect(lines[4]).toContain("`verify:docs`");
    expect(lines[4]).toContain("`wemind rebuild`");
    // 代码以外的文本一个字都不能少（除去并回后多出的空白）
    const compact = (s: string) => s.replace(/\s+/g, "");
    expect(compact(output)).toBe(compact(input));
  });

  it("只替换代码外的裸 <，行内代码和围栏代码保持原样", () => {
    const input = [
      "比较 1 < 2，标签 <tag>，行内 `<T>` 和 `a < b`，未闭合 ` 3 < 4。",
      "",
      "```ts",
      "const ok = a < b;",
      "```",
      "",
      "~~~~",
      "```",
      "1 < 2",
      "```",
      "~~~~",
    ].join("\n");

    expect(sanitizeWechatMarkdown(input)).toBe(
      [
        "比较 1 ＜ 2，标签 ＜tag>，行内 `<T>` 和 `a < b`，未闭合 ` 3 ＜ 4。",
        "",
        "```ts",
        "const ok = a < b;",
        "```",
        "",
        "~~~~",
        "```",
        "1 < 2",
        "```",
        "~~~~",
      ].join("\n"),
    );
  });

  it("保留嵌套列表，并把嵌套项下的缩进续行并到嵌套项", () => {
    const input = ["- 顶层", "  - 子项", "    继续 `a < b`", "", "- 下一项"].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(
      ["- 顶层", "  - 子项 继续 `a < b`", "", "- 下一项"].join("\n"),
    );
  });

  it("空行后的缩进续行变成顶级段落", () => {
    const input = ["- 项", "  续行", "", "  空行后的段 `x < y`"].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(["- 项 续行", "", "空行后的段 `x < y`"].join("\n"));
  });

  it("列表里的围栏代码块原样保留", () => {
    const input = ["- 示例：", "  ```ts", "  const x = a < b;", "  ```"].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(input);
  });

  it("顶级 4 空格缩进代码块按代码保留，不解析其中的列表和围栏", () => {
    const input = [
      "    - foo <bar>",
      "    next < line",
      "",
      "    ```ts",
      "    const x = a < b;",
      "    ```",
    ].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(input);
  });

  it("列表内围栏关闭后保留列表状态，围栏后的缩进续行去缩进为顶级段落", () => {
    const input = [
      "- 说明:",
      "  ```ts",
      "  const x = a < b;",
      "  ```",
      "  后续 `a < b` 和 <tag>",
    ].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(
      ["- 说明:", "  ```ts", "  const x = a < b;", "  ```", "后续 `a < b` 和 ＜tag>"].join("\n"),
    );
  });

  it("识别列表项同行开启的围栏，围栏后的闭合符号不会被当成新的开启", () => {
    const input = ["- ```ts", "  const x = a < b;", "  ```", "  后续 <tag>", "运行 <tail>"].join(
      "\n",
    );
    expect(sanitizeWechatMarkdown(input)).toBe(
      ["- ```ts", "  const x = a < b;", "  ```", "后续 ＜tag>", "运行 ＜tail>"].join("\n"),
    );
  });

  it("反斜杠转义的反引号不开启行内代码，代码外的 < 仍被替换", () => {
    const input = "用 \\`a < b\\` 表示";
    expect(sanitizeWechatMarkdown(input)).toBe("用 \\`a ＜ b\\` 表示");
  });

  it("跨行行内代码内容保持原样，闭合后的 < 正常替换", () => {
    const input = ["说明 `跨行 <tag>", "第二行 a < b` 结束 <tail>"].join("\n");
    expect(sanitizeWechatMarkdown(input)).toBe(
      ["说明 `跨行 <tag>", "第二行 a < b` 结束 ＜tail>"].join("\n"),
    );
  });

  it("保留 autolink，只替换普通的裸 <", () => {
    const input = "链接 <https://example.com/a?x=1&y=2> 和 <user@example.com>，裸 <tag>";
    expect(sanitizeWechatMarkdown(input)).toBe(
      "链接 <https://example.com/a?x=1&y=2> 和 <user@example.com>，裸 ＜tag>",
    );
  });

  it("保持 CRLF 行尾且可以重复调用", () => {
    const input = ["- 项", "  续行 `x`", "  再来 <tag>"].join("\r\n");
    const once = sanitizeWechatMarkdown(input);
    expect(once).toBe(["- 项 续行 `x` 再来 ＜tag>"].join("\r\n"));
    expect(sanitizeWechatMarkdown(once)).toBe(once);
  });
});
