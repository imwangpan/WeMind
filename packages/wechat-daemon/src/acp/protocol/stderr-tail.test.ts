import { describe, expect, it } from "vitest";
import { StderrTailer } from "./stderr-tail.js";

describe("StderrTailer", () => {
  it("只保留最后 N 行，超出的被挤掉", () => {
    const t = new StderrTailer(3);
    for (let i = 1; i <= 5; i++) t.push(`line ${i}\n`);
    expect(t.text()).toBe("line 3\nline 4\nline 5");
    expect(t.size).toBe(3);
  });

  it("跨 chunk 的残行会拼起来，不是按块截断", () => {
    const t = new StderrTailer(10);
    t.push("TypeError: cannot read pro");
    t.push("perty of undefined\n    at foo\n");
    expect(t.text()).toBe("TypeError: cannot read property of undefined\n    at foo");
  });

  it("空行和纯空白行不进尾部", () => {
    const t = new StderrTailer(10);
    t.push("a\n\n   \n b \n");
    expect(t.text()).toBe("a\n   \n b ");
  });

  it("没有子进程可排空时直接返回已有尾部，不等待", async () => {
    const t = new StderrTailer();
    t.push("boom\n");
    await expect(t.onExit(undefined, 5)).resolves.toBe("boom");
  });

  it("一个字都没有时返回占位标记而不是空串", async () => {
    const t = new StderrTailer();
    await expect(t.onExit(undefined, 5)).resolves.toBe("(stderr 无输出)");
  });

  it("排空后就封口：之后到达的块不再收", () => {
    const t = new StderrTailer(10);
    t.push("last\n");
    t.drain(undefined);
    t.push("too late\n");
    expect(t.text()).toBe("last");
  });
});
