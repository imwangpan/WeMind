import { describe, it, expect } from "vitest";

import { classifyILinkCode, describeILinkCode, ILinkError } from "./error-codes.js";

describe("classifyILinkCode", () => {
  it("0 / undefined / null 都是 ok", () => {
    expect(classifyILinkCode(0)).toBe("ok");
    expect(classifyILinkCode(undefined)).toBe("ok");
    expect(classifyILinkCode(null)).toBe("ok");
  });

  it("实测到的三个码各归一类", () => {
    expect(classifyILinkCode(-1)).toBe("invalid_cursor");
    expect(classifyILinkCode(-2)).toBe("param_error");
    expect(classifyILinkCode(-14)).toBe("session_expired");
  });

  it("没见过的码仍然归 unknown", () => {
    expect(classifyILinkCode(-3)).toBe("unknown");
  });
});

describe("describeILinkCode", () => {
  it("-1 的提示是「清空游标重新同步」，不是「重试」", () => {
    const d = describeILinkCode(-1);
    expect(d.label).toContain("游标无效");
    expect(d.hint).toContain("清空");
  });

  it("-2 的提示说明超限等时间不恢复、只有换 token 值得重试", () => {
    const d = describeILinkCode(-2);
    expect(d.hint).toContain("超限");
    expect(d.hint).toContain("换新 token");
  });
});

describe("ILinkError", () => {
  it("携带原始码与分类，-1 不再被当成未知码", () => {
    const e = new ILinkError("getUpdates", -1);
    expect(e.code).toBe(-1);
    expect(e.kind).toBe("invalid_cursor");
    expect(e.message).toContain("游标无效");
    expect(e.message).not.toContain("未知错误码");
  });
});
