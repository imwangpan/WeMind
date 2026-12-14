import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { initTasks, resetTasksForTest } from "../tasks/task-manager.js";
import { readUiRuntime, uiRuntimePath } from "./auth.js";
import { startUiApiServer, type UiApiHandle } from "./server.js";

let root: string;
let dir: string;
let handle: UiApiHandle | null;
const oldPort = process.env.WEMIND_UI_PORT;
const oldEnabled = process.env.WEMIND_UI;
const oldAuth = process.env.WEMIND_UI_AUTH;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-ui-api-"));
  dir = path.join(root, "acct");
  fs.mkdirSync(dir);
  process.env.WEMIND_UI = "1";
  process.env.WEMIND_UI_PORT = "0";
  delete process.env.WEMIND_UI_AUTH;
  resetTasksForTest(dir);
  initTasks(dir);
  handle = null;
});

afterEach(async () => {
  await handle?.close();
  handle = null;
  resetTasksForTest();
  fs.rmSync(root, { recursive: true, force: true });
  if (oldPort === undefined) delete process.env.WEMIND_UI_PORT;
  else process.env.WEMIND_UI_PORT = oldPort;
  if (oldEnabled === undefined) delete process.env.WEMIND_UI;
  else process.env.WEMIND_UI = oldEnabled;
  if (oldAuth === undefined) delete process.env.WEMIND_UI_AUTH;
  else process.env.WEMIND_UI_AUTH = oldAuth;
});

function request(
  port: number,
  urlPath: string,
  opts: { method?: string; token?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, ...opts.headers };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.body) headers["content-type"] = "application/json";
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: urlPath,
        method: opts.method ?? "GET",
        headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function start(): Promise<UiApiHandle> {
  const started = await startUiApiServer({
    dataDir: dir,
    accountKey: "acct",
    owner: "owner-1",
    version: "0.0.0-test",
    log: { info: () => {}, warn: () => {} },
  });
  expect(started).not.toBeNull();
  handle = started;
  return started as UiApiHandle;
}

function json(body: string): any {
  return JSON.parse(body);
}

describe("本地 UI API", () => {
  it("写 ui.json，health 不需要 token，其它接口要 Bearer", async () => {
    const started = await start();
    expect(readUiRuntime(dir)?.port).toBe(started.port);
    const health = await request(started.port, "/api/v1/health");
    expect(health.status).toBe(200);
    expect(json(health.body).data.pid).toBe(process.pid);

    const noToken = await request(started.port, "/api/v1/overview");
    expect(noToken.status).toBe(401);
    const ok = await request(started.port, "/api/v1/overview", { token: started.runtime.token });
    expect(ok.status).toBe(200);
    expect(json(ok.body).data.account.key).toBe("acct");
  });

  it("拒绝外部 Host 和跨站 Origin", async () => {
    const started = await start();
    const badHost = await request(started.port, "/api/v1/health", {
      headers: { host: "evil.example" },
    });
    expect(badHost.status).toBe(403);
    const badOrigin = await request(started.port, "/api/v1/health", {
      headers: { origin: "https://evil.example" },
    });
    expect(badOrigin.status).toBe(403);
  });

  it("返回任务列表、详情、日志和脱敏配置", async () => {
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "owner-1",
            agent: "worker",
            key: "task-1@owner-1",
            status: "interrupted",
            turns: 2,
            startedAt: Date.now() - 5000,
            lastOutput: "第一行\n第二行",
            cwd: "D:/work",
            origin: "user",
          },
        ],
        nextId: { "owner-1": 2 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    fs.writeFileSync(path.join(dir, "daemon.log"), "[wemind/x][INFO] one\n[wemind/x][ERROR] bad\n");
    fs.writeFileSync(
      path.join(dir, "brain.json"),
      JSON.stringify({ agent: "opencode", model: "m1", worker: { agent: "kiro" }, presets: {} }),
    );
    fs.writeFileSync(
      path.join(dir, "wechat-settings.json"),
      JSON.stringify({ version: 1, replyStyle: "concise", delegation: "off" }),
    );
    fs.writeFileSync(
      path.join(dir, "control-mcp.json"),
      JSON.stringify({
        protocol: 1,
        pid: process.pid,
        url: "http://127.0.0.1:43210/mcp",
        token: "secret-token",
        auth: true,
        version: "0.0.0-test",
        startedAt: 1,
      }),
    );
    const started = await start();
    const auth = { token: started.runtime.token };

    const list = await request(started.port, "/api/v1/tasks?limit=10", auth);
    expect(list.status).toBe(200);
    expect(json(list.body).data).toHaveLength(1);
    expect(json(list.body).data[0].statusLabel).toBe("待继续");

    const detail = await request(started.port, "/api/v1/tasks/1", auth);
    expect(json(detail.body).data.lastOutput).toContain("第二行");
    expect(json(detail.body).data.cwd).toBe("D:/work");

    const logs = await request(started.port, "/api/v1/logs?tail=10&errors=1", auth);
    expect(json(logs.body).data.shown.join("\n")).toContain("bad");

    const config = await request(started.port, "/api/v1/config", auth);
    expect(json(config.body).data.brain.agent).toBe("opencode");
    expect(json(config.body).data.wechat.delegation).toBe("off");
    expect(json(config.body).data.controlMcp.port).toBe(43210);
    expect(JSON.stringify(config.body)).not.toContain("secret-token");

    const updated = await request(started.port, "/api/v1/config", {
      ...auth,
      method: "PATCH",
      body: JSON.stringify({ agent: "codex", model: null, replyStyle: null, homeMode: "direct" }),
    });
    expect(updated.status).toBe(200);
    expect(json(updated.body).data.config.brain.agent).toBe("codex");
    expect(json(updated.body).data.restartRequired).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "brain.json"), "utf8")).agent).toBe("codex");
  });

  it("停止待继续任务；不存在或不可重试时返回受控错误", async () => {
    fs.writeFileSync(
      path.join(dir, "tasks.json"),
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 1,
            userId: "owner-1",
            agent: "worker",
            key: "task-1@owner-1",
            status: "interrupted",
            turns: 0,
            startedAt: 1,
          },
        ],
        nextId: { "owner-1": 2 },
      }),
    );
    resetTasksForTest(dir);
    initTasks(dir);
    const started = await start();
    const auth = { token: started.runtime.token, method: "POST" };

    const stopped = await request(started.port, "/api/v1/tasks/1/stop", auth);
    expect(stopped.status).toBe(200);
    expect(json(stopped.body).data.message).toContain("清掉");

    const missing = await request(started.port, "/api/v1/tasks/99/stop", auth);
    expect(missing.status).toBe(404);
    expect(json(missing.body).error.code).toBe("TASK_NOT_FOUND");

    const retry = await request(started.port, "/api/v1/tasks/99/retry", auth);
    expect(retry.status).toBe(404);
  });

  it("提供接口目录，并对已知路径的错误方法回 405 + Allow", async () => {
    const started = await start();
    const token = started.runtime.token;
    const directory = await request(started.port, "/api/v1", { token });
    expect(directory.status).toBe(200);
    const routes = json(directory.body).data.routes as Array<{ method: string; path: string }>;
    expect(routes.map((r) => r.path)).toContain("/api/v1/tasks");
    expect(routes.map((r) => r.path)).toContain("/api/v1/chat/export");

    const wrongMethod = await request(started.port, "/api/v1/tasks", { method: "DELETE", token });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.allow).toBe("GET");
    expect(json(wrongMethod.body).error.code).toBe("METHOD_NOT_ALLOWED");

    const unknown = await request(started.port, "/api/v1/nope", { token });
    expect(unknown.status).toBe(404);

    // 非法百分号编码是客户端发错了请求（400），不该溢成 500
    const badEncoding = await request(started.port, "/api/v1/tasks/%E0%A4%A", { token });
    expect(badEncoding.status).toBe(400);
    expect(json(badEncoding.body).error.code).toBe("BAD_PATH");
    const badEncodingInHeader = await request(started.port, "/api/v1/tasks/%E0%A4%A", {
      method: "DELETE",
      token,
    });
    expect(badEncodingInHeader.status).toBe(400);

    // 路径里合法编码的 id 仍能解出来
    const encodedId = await request(started.port, "/api/v1/tasks/%31", { token });
    expect(encodedId.status).toBe(404);
    expect(json(encodedId.body).error.code).toBe("TASK_NOT_FOUND");
  });

  it("关闭时移除自己的 ui.json", async () => {
    const started = await start();
    await started.close();
    expect(fs.existsSync(uiRuntimePath(dir))).toBe(false);
  });

  it("读写 TUI 主题", async () => {
    const started = await start();
    const initial = await request(started.port, "/api/v1/tui-theme", {
      token: started.runtime.token,
    });
    expect(initial.status).toBe(200);
    expect(json(initial.body).data.theme).toBe("auto");

    const patched = await request(started.port, "/api/v1/tui-theme", {
      method: "PATCH",
      token: started.runtime.token,
      body: JSON.stringify({ theme: "dark" }),
    });
    expect(patched.status).toBe(200);
    expect(json(patched.body).data.theme).toBe("dark");
    const saved = JSON.parse(fs.readFileSync(path.join(root, "tui.json"), "utf8"));
    expect(saved.theme).toBe("dark");

    const bad = await request(started.port, "/api/v1/tui-theme", {
      method: "PATCH",
      token: started.runtime.token,
      body: JSON.stringify({ theme: "sepia" }),
    });
    expect(bad.status).toBe(400);
  });
});
