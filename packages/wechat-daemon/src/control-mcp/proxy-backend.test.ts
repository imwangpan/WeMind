import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { proxyRuntimePath, resolveProxyBackend } from "./proxy-backend.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-proxy-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("control-mcp proxy backend", () => {
  it("环境变量优先，且必须 URL 与 token 同时给", () => {
    const backend = resolveProxyBackend(
      {
        WEMIND_CONTROL_URL: "http://127.0.0.1:1234/mcp",
        WEMIND_CONTROL_TOKEN: "env-token",
      },
      dir,
    );
    expect(backend).toMatchObject({
      protocol: 1,
      url: "http://127.0.0.1:1234/mcp",
      token: "env-token",
      source: "env",
    });

    expect(() =>
      resolveProxyBackend({ WEMIND_CONTROL_URL: "http://127.0.0.1:1/mcp" }, dir),
    ).toThrow(/必须同时设置/);
  });

  it("从 WEMIND_CONTROL_RUNTIME 指向的文件读取", () => {
    const file = path.join(dir, "custom-runtime.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ protocol: 1, url: "http://127.0.0.1:4321/mcp", token: "file-token" }),
    );
    const backend = resolveProxyBackend({ WEMIND_CONTROL_RUNTIME: file }, dir);
    expect(backend).toMatchObject({
      url: "http://127.0.0.1:4321/mcp",
      token: "file-token",
      source: "runtime",
    });
    expect(proxyRuntimePath(dir, { WEMIND_CONTROL_RUNTIME: file })).toBe(file);
  });

  it("缺 runtime 文件时给出启动 daemon 的提示", () => {
    expect(() => resolveProxyBackend({}, dir)).toThrow(/daemon 没有在运行.*wemind start/s);
  });

  it("拒绝非本机地址", () => {
    fs.writeFileSync(
      proxyRuntimePath(dir, {}),
      JSON.stringify({ protocol: 1, url: "http://example.com/mcp", token: "x" }),
    );
    expect(() => resolveProxyBackend({}, dir)).toThrow(/只允许本机/);
  });
});
