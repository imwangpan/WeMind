import { describe, expect, it } from "vitest";

import {
  buildMatchExpr,
  likePattern,
  normalizeForSearch,
  redactSecrets,
  segmentText,
} from "./segment.js";
import { desegment } from "./search.js";

describe("normalizeForSearch", () => {
  it("全角转半角、折叠空白、去掉零宽字符", () => {
    expect(normalizeForSearch("\u3000报　错！\u200b  好")).toBe("报 错! 好");
  });

  it("空串与纯空白返回空串", () => {
    expect(normalizeForSearch("")).toBe("");
    expect(normalizeForSearch("   \n\t ")).toBe("");
  });
});

describe("segmentText", () => {
  it("汉字逐字切开，英文数字保持整词", () => {
    expect(segmentText("报错了v24.21")).toBe("报 错 了 v24.21");
  });

  it("已经是空格的文本不会产生双空格", () => {
    expect(segmentText("报 错 了")).toBe("报 错 了");
  });
});

describe("buildMatchExpr", () => {
  it("多字词拼成短语，顺序敏感", () => {
    const m = buildMatchExpr("报错");
    expect(m.mode).toBe("phrase");
    expect(m.expr).toBe('"报 错"');
    expect(m.terms).toEqual([["报", "错"]]);
  });

  it("空格分隔的多个词用 AND 连接", () => {
    expect(buildMatchExpr("报错 日志").expr).toBe('"报 错" AND "日 志"');
  });

  it("模糊模式改用 NEAR 并带上词长作为距离", () => {
    const m = buildMatchExpr("报错", { fuzzy: true });
    expect(m.mode).toBe("near");
    expect(m.expr).toBe('NEAR("报" "错", 2)');
  });

  it("单字模糊仍按短语处理（NEAR 对单词无意义）", () => {
    expect(buildMatchExpr("错", { fuzzy: true }).expr).toBe('"错"');
  });

  it("显式星号保留前缀检索语义", () => {
    expect(buildMatchExpr("nod*").expr).toBe('"nod"*');
  });

  it("剔除 FTS 语法字符并拆成多词，空关键词返回空表达式", () => {
    expect(buildMatchExpr('a"b(c):d^e').expr).toBe('"a" AND "b" AND "c" AND "d" AND "e"');
    expect(buildMatchExpr("   ").expr).toBe("");
  });
});

describe("likePattern", () => {
  it("字符间插 %，把用户输入变成宽松匹配", () => {
    expect(likePattern("报错")).toBe("%报%错%");
  });

  it("剔除 LIKE 自身的通配符，避免用户输入变成全表扫", () => {
    expect(likePattern("a%b_c")).toBe("%a%b%c%");
    expect(likePattern("  ")).toBe("");
  });
});

describe("redactSecrets", () => {
  it("屏蔽常见密钥前缀，保留可辨识的前几个字符", () => {
    expect(redactSecrets("key=sk-abcdefghijklmn end")).toBe("key=sk-*** end");
    expect(redactSecrets("token ghp_abcdefghijklmnopqrst end")).toBe("token ghp_*** end");
    expect(redactSecrets("Authorization: Bearer abcdefghijklmnop")).toBe(
      "Authorization: Bearer ***",
    );
  });

  it("普通中文句子不被改写", () => {
    expect(redactSecrets("帮我看看这个报错")).toBe("帮我看看这个报错");
  });
});

describe("desegment", () => {
  it("把相邻汉字之间的切分空格收掉", () => {
    expect(desegment("今 天 报 错 orange 了")).toBe("今天报错 orange 了");
  });
});
