import { afterEach, describe, expect, it } from "vitest";

import { parseTaskJsonArgs, taskJsonParseError, taskUsageError } from "./cli-task-api.js";

afterEach(() => {
  process.exitCode = undefined;
});

describe("task JSON CLI 参数", () => {
  it("解析 --json / --from / --request-id，不影响正文位置参数", () => {
    const parsed = parseTaskJsonArgs([
      "#2",
      "看一下",
      "--json",
      "--from",
      "7",
      "--request-id",
      "req-1",
      "--expects-reply",
    ]);
    expect(parsed.json).toBe(true);
    expect(parsed.from).toBe(7);
    expect(parsed.requestId).toBe("req-1");
    expect(parsed.expectsReply).toBe(true);
    expect(parsed.args).toEqual(["#2", "看一下"]);
    expect(parsed.error).toBeUndefined();
  });

  it("--json 下缺值也返回稳定 JSON，而不是抛到上层打日志", () => {
    const parsed = parseTaskJsonArgs(["#2", "看一下", "--json", "--from"]);
    const output = taskJsonParseError(parsed);
    expect(process.exitCode).toBe(2);
    const body = JSON.parse(output ?? "{}") as {
      schemaVersion: number;
      ok: boolean;
      error: { code: string };
    };
    expect(body).toMatchObject({
      schemaVersion: 1,
      ok: false,
      error: { code: "invalid_argument" },
    });
  });

  it("人类模式下参数错误继续抛出", () => {
    const parsed = parseTaskJsonArgs(["#2", "--from", "x"]);
    expect(() => taskJsonParseError(parsed)).toThrow(/正整数/);
  });

  it("taskUsageError 返回退出码 2 的稳定 JSON", () => {
    const body = JSON.parse(taskUsageError("缺编号")) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(process.exitCode).toBe(2);
    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({ code: "invalid_argument", message: "缺编号" });
  });
});
