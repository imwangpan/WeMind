import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ControlRuntime } from "../shared/protocol.js";
import {
  probeControlRuntime,
  proxyRuntimePath,
  resolveAccountDataDir,
  resolveProxyBackend,
} from "./proxy-backend.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-control-proxy-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeRuntime(account: string, pid = process.pid): ControlRuntime {
  const accountDir = path.join(dir, account);
  fs.mkdirSync(accountDir, { recursive: true });
  const runtime: ControlRuntime = {
    protocol: 1,
    pid,
    url: "http://127.0.0.1:4321/mcp",
    token: `${account}-token`,
    auth: true,
    version: "0.0.0-test",
    startedAt: 1,
  };
  fs.writeFileSync(path.join(accountDir, "control-mcp.json"), JSON.stringify(runtime));
  return runtime;
}

function writeRegistry(defaultKey: string, keys: string[]): void {
  fs.writeFileSync(
    path.join(dir, "accounts.json"),
    JSON.stringify({
      default: defaultKey,
      accounts: Object.fromEntries(keys.map((key) => [key, { key }])),
    }),
  );
}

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

  it("runtime 里的 pid 已退出时不再抛 fetch failed", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(dead).toBeGreaterThan(0);
    writeRuntime("aaa", dead!);
    expect(() => resolveProxyBackend({}, path.join(dir, "aaa"))).toThrow(
      /daemon 进程.*已不在.*wemind start/s,
    );
  });

  it("拒绝非本机地址", () => {
    fs.writeFileSync(
      proxyRuntimePath(dir, {}),
      JSON.stringify({ protocol: 1, url: "http://example.com/mcp", token: "x" }),
    );
    expect(() => resolveProxyBackend({}, dir)).toThrow(/只允许本机/);
  });

  it("默认账号没有 runtime 时，选择唯一正在运行的非默认账号", () => {
    writeRegistry("aaa", ["aaa", "bbb"]);
    writeRuntime("bbb");
    expect(resolveAccountDataDir({}, dir)).toBe(path.join(dir, "bbb"));
  });

  it("多个账号都在运行时要求 --key，不替用户猜", () => {
    writeRegistry("aaa", ["aaa", "bbb"]);
    writeRuntime("aaa");
    writeRuntime("bbb");
    expect(() => resolveAccountDataDir({}, dir)).toThrow(/多个账号.*--key/s);
  });

  it("多个 runtime 但进程都不在时给出明确错误", () => {
    writeRegistry("aaa", ["aaa", "bbb"]);
    writeRuntime("aaa", 0);
    writeRuntime("bbb", 0);
    expect(() => resolveAccountDataDir({}, dir)).toThrow(/都没有在运行.*--key/s);
  });

  it("显式 WECHAT_DATA_DIR / WECHAT_ACCOUNT 优先于扫描", () => {
    writeRegistry("aaa", ["aaa", "bbb"]);
    writeRuntime("aaa");
    writeRuntime("bbb");
    expect(resolveAccountDataDir({ WECHAT_ACCOUNT: "bbb" }, dir)).toBe(path.join(dir, "bbb"));
    expect(resolveAccountDataDir({ WECHAT_DATA_DIR: "C:/custom" }, dir)).toBe("C:/custom");
  });

  it("probeControlRuntime 校验 health 的 pid，不把旧 token 当活端点", async () => {
    const server = http.createServer((req, res) => {
      if (req.url !== "/health") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, protocol: 1, pid: process.pid }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const runtime: ControlRuntime = {
      protocol: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${port}/mcp`,
      token: "secret",
      auth: true,
      version: "0.0.0-test",
      startedAt: 1,
    };
    try {
      await expect(probeControlRuntime(runtime)).resolves.toBe(true);
      await expect(probeControlRuntime({ ...runtime, pid: process.pid + 1 })).resolves.toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
