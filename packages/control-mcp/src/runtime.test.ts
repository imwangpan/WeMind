import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveBackend, runtimeFilePath } from "./runtime.js";

const CONTROL_RUNTIME_FILE = "control-mcp.json";

let dir: string | undefined;

function tempDir(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-bridge-"));
  return dir;
}

afterEach(() => {
  delete process.env.WEMIND_CONTROL_RUNTIME;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("control-mcp runtime", () => {
  it("优先使用 WEMIND_CONTROL_URL / TOKEN", () => {
    const backend = resolveBackend(
      {
        WEMIND_CONTROL_URL: "http://127.0.0.1:1234/mcp",
        WEMIND_CONTROL_TOKEN: "env-token",
      },
      tempDir(),
    );
    expect(backend).toEqual({
      url: "http://127.0.0.1:1234/mcp",
      token: "env-token",
      source: "env",
    });
  });

  it("只有 URL 或只有 TOKEN 时报错", () => {
    expect(() =>
      resolveBackend({ WEMIND_CONTROL_URL: "http://127.0.0.1:1234/mcp" }, tempDir()),
    ).toThrow(/必须同时设置/);
  });

  it("读 daemon 写的 runtime 文件", () => {
    const dataDir = tempDir();
    fs.writeFileSync(
      path.join(dataDir, CONTROL_RUNTIME_FILE),
      JSON.stringify({
        protocol: 1,
        pid: 1,
        url: "http://127.0.0.1:2345/mcp",
        token: "file-token",
        version: "0.1.0",
        startedAt: 1,
      }),
    );
    expect(resolveBackend({}, dataDir)).toEqual({
      url: "http://127.0.0.1:2345/mcp",
      token: "file-token",
      source: "runtime",
    });
  });

  it("没有显式 dataDir 时优先 WECHAT_DATA_DIR", () => {
    const dataDir = tempDir();
    expect(runtimeFilePath(undefined, { WECHAT_DATA_DIR: dataDir })).toBe(
      path.join(dataDir, CONTROL_RUNTIME_FILE),
    );
  });

  it("文件不存在时提示先启动 daemon", () => {
    expect(() => resolveBackend({}, tempDir())).toThrow(/没有在运行/);
    expect(runtimeFilePath(tempDir())).toContain(CONTROL_RUNTIME_FILE);
  });

  it("拒绝非本机地址", () => {
    expect(() =>
      resolveBackend(
        {
          WEMIND_CONTROL_URL: "http://192.168.1.10:1234/mcp",
          WEMIND_CONTROL_TOKEN: "x",
        },
        tempDir(),
      ),
    ).toThrow(/只允许本机地址/);
  });
});
