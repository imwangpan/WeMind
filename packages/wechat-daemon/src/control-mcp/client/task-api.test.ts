import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { callTaskApi } from "./task-api.js";

let dir = "";
let server: http.Server | null = null;
let seenHeaders: http.IncomingHttpHeaders = {};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-task-api-client-"));
  delete process.env.WEMIND_TASK_ROLE;
  delete process.env.WEMIND_CONTROL_ROLE;
});

afterEach(async () => {
  delete process.env.WEMIND_TASK_ROLE;
  delete process.env.WEMIND_CONTROL_ROLE;
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function startTaskApi(): Promise<void> {
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          ok: true,
          data: { tasks: [] },
          meta: { daemonPid: process.pid, generatedAt: Date.now(), source: "daemon" },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  fs.writeFileSync(
    path.join(dir, "control-mcp.json"),
    JSON.stringify({
      protocol: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${port}/mcp`,
      token: "test-token",
      auth: true,
      version: "0.0.0-test",
      startedAt: 1,
    }),
  );
}

describe("任务 API 客户端来源", () => {
  it("WEMIND_TASK_ROLE=worker 时带 x-wemind-source: worker", async () => {
    await startTaskApi();
    process.env.WEMIND_TASK_ROLE = "worker";
    await callTaskApi({ action: "list" }, { key: "unused", dataDir: dir });
    expect(seenHeaders["x-wemind-source"]).toBe("worker");
  });

  it("WEMIND_TASK_ROLE 优先于旧的 WEMIND_CONTROL_ROLE", async () => {
    await startTaskApi();
    process.env.WEMIND_TASK_ROLE = "worker";
    process.env.WEMIND_CONTROL_ROLE = "brain";
    await callTaskApi({ action: "list" }, { key: "unused", dataDir: dir });
    expect(seenHeaders["x-wemind-source"]).toBe("worker");
  });

  it("旧 WEMIND_CONTROL_ROLE 仍然兼容；都没有时不带身份头", async () => {
    await startTaskApi();
    process.env.WEMIND_CONTROL_ROLE = "worker";
    await callTaskApi({ action: "list" }, { key: "unused", dataDir: dir });
    expect(seenHeaders["x-wemind-source"]).toBe("worker");

    delete process.env.WEMIND_CONTROL_ROLE;
    seenHeaders = {};
    await callTaskApi({ action: "list" }, { key: "unused", dataDir: dir });
    expect(seenHeaders["x-wemind-source"]).toBeUndefined();
  });
});
