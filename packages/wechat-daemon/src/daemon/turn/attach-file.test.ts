import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { onAttachFile, REMOTE_MEDIA_MAX_BYTES, type AttachFileDeps } from "./attach-file.js";
import { REMOTE_IMAGE_MAX_BYTES } from "../messaging/image-reply.js";
import type { StagedAttachment, TurnHandle } from "./contracts.js";

const dirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-attach-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fakeTurn(cwd?: string, over: Partial<TurnHandle> = {}) {
  const items: StagedAttachment[] = [];
  const handle: TurnHandle = {
    cwd,
    stageAttachment(item) {
      const dup = items.find((x) => x.sourceKey === item.sourceKey && x.kind === item.kind);
      if (dup) {
        return {
          ok: true,
          alreadyStaged: true,
          kind: dup.kind,
          name: dup.name,
          size: dup.size,
        };
      }
      items.push(item);
      return { ok: true, alreadyStaged: false, kind: item.kind, name: item.name, size: item.size };
    },
    recordInbound() {},
    stop() {},
    ...over,
  };
  return { handle, items };
}

const context = (over: Partial<Parameters<typeof onAttachFile>[0]> = {}) => ({
  source: "brain" as const,
  owner: "owner-1",
  ...over,
});

describe("onAttachFile", () => {
  it("brain 本地绝对路径：按扩展名分类并暂存，返回 note 而非发送", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "图片.png");
    fs.writeFileSync(file, "png-bytes");
    const { handle, items } = fakeTurn(dir);
    const result = await onAttachFile(
      context(),
      { source: file },
      { activeTurns: new Map([["brain:owner-1", handle]]) },
    );
    expect(result).toMatchObject({
      ok: true,
      staged: true,
      kind: "image",
      name: "图片.png",
      size: 9,
      alreadyStaged: false,
    });
    if (result.ok) expect(result.note).toContain("最终回复");
    expect(items).toHaveLength(1);
    expect(items[0]?.data.toString()).toBe("png-bytes");
  });

  it("相对路径按当前回合 cwd 解析；没有 cwd 时报 RELATIVE_PATH", async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "report.pdf"), "pdf");
    const withCwd = fakeTurn(dir);
    const ok = await onAttachFile(
      context(),
      { source: "report.pdf" },
      { activeTurns: new Map([["brain:owner-1", withCwd.handle]]) },
    );
    expect(ok).toMatchObject({ ok: true, kind: "file", name: "report.pdf" });

    const noCwd = fakeTurn(undefined);
    const bad = await onAttachFile(
      context(),
      { source: "report.pdf" },
      { activeTurns: new Map([["brain:owner-1", noCwd.handle]]) },
    );
    expect(bad).toMatchObject({ ok: false, error: { code: "RELATIVE_PATH" } });
    expect(noCwd.items).toHaveLength(0);
  });

  it("file:// 路径与显式 kind=video 生效", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "clip.bin");
    fs.writeFileSync(file, "video");
    const { handle, items } = fakeTurn(dir);
    const result = await onAttachFile(
      context(),
      { source: pathToFileURL(file).href, kind: "video" },
      { activeTurns: new Map([["brain:owner-1", handle]]) },
    );
    expect(result).toMatchObject({ ok: true, kind: "video" });
    expect(items[0]?.kind).toBe("video");
  });

  it("敏感文件拒绝并记 pending；放行后同一路径可暂存", async () => {
    const dir = tmpDir();
    const file = path.join(dir, ".env");
    fs.writeFileSync(file, "SECRET=1");
    const rememberPending = vi.fn();
    const activeTurns = new Map<string, TurnHandle>();
    const turn = fakeTurn(dir);
    activeTurns.set("brain:owner-1", turn.handle);
    const deps: AttachFileDeps = {
      activeTurns,
      sensitiveAllow: { active: () => false, rememberPending },
    };
    const blocked = await onAttachFile(context(), { source: file }, deps);
    expect(blocked).toMatchObject({ ok: false, error: { code: "SENSITIVE_FILE" } });
    expect(rememberPending).toHaveBeenCalledWith("owner-1", [
      expect.objectContaining({ src: file }),
    ]);
    expect(turn.items).toHaveLength(0);

    const allowed = await onAttachFile(
      context(),
      { source: file },
      {
        activeTurns,
        sensitiveAllow: { active: () => true, rememberPending },
      },
    );
    expect(allowed).toMatchObject({ ok: true, kind: "file", name: ".env" });
  });

  it("external 会话拒绝；brain 传 from_task_id 拒绝；无活跃回合报 NO_ACTIVE_TURN", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "x");
    const { handle } = fakeTurn(dir);
    const activeTurns = new Map([["brain:owner-1", handle]]);
    expect(
      await onAttachFile(context({ source: "external" }), { source: file }, { activeTurns }),
    ).toMatchObject({ ok: false, error: { code: "EXTERNAL_SESSION_UNSUPPORTED" } });
    expect(
      await onAttachFile(context(), { source: file, from_task_id: 3 }, { activeTurns }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });
    expect(
      await onAttachFile(context(), { source: file }, { activeTurns: new Map() }),
    ).toMatchObject({ ok: false, error: { code: "NO_ACTIVE_TURN" } });
  });

  it("worker 绑定任务：缺身份、头任务不一致、任务不属于 owner 都拒绝，匹配时落到 task 回合", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "x");
    const taskTurn = fakeTurn(dir);
    const activeTurns = new Map([["task:9", taskTurn.handle]]);
    const findTask = vi.fn((_owner: string, id: number) =>
      id === 9 ? { id: 9, userId: "owner-1" } : null,
    );
    const deps = { activeTurns, findTask };
    const worker = context({ source: "worker" });

    expect(await onAttachFile(worker, { source: file }, deps)).toMatchObject({
      ok: false,
      error: { code: "WORKER_IDENTITY_REQUIRED" },
    });

    expect(
      await onAttachFile({ ...worker, headerTaskId: 9 }, { source: file, from_task_id: 8 }, deps),
    ).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

    expect(
      await onAttachFile({ ...worker, headerTaskId: 7 }, { source: file }, deps),
    ).toMatchObject({ ok: false, error: { code: "TASK_NOT_FOUND" } });

    const ok = await onAttachFile({ ...worker, headerTaskId: 9 }, { source: file }, deps);
    expect(ok).toMatchObject({ ok: true, kind: "file", name: "a.txt" });
    expect(findTask).toHaveBeenCalledWith("owner-1", 9);
  });

  it("参数校验：未知字段、非法 kind、非法 from_task_id 都报 INVALID_ARGUMENT", async () => {
    const deps = { activeTurns: new Map<string, TurnHandle>() };
    expect(await onAttachFile(context(), null, deps)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENT" },
    });
    expect(await onAttachFile(context(), { source: "a.png", extra: 1 }, deps)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENT" },
    });
    expect(await onAttachFile(context(), { source: "a.png", kind: "audio" }, deps)).toMatchObject({
      ok: false,
      error: { code: "INVALID_ARGUMENT" },
    });
    expect(await onAttachFile(context(), { source: "a.png", from_task_id: 0 }, deps)).toMatchObject(
      {
        ok: false,
        error: { code: "INVALID_ARGUMENT" },
      },
    );
  });

  it("远程文件/视频简单下载：跟随重定向、按 Content-Disposition 命名", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/redirect")) {
        return new Response(null, { status: 302, headers: { location: "/file" } });
      }
      return new Response("remote-pdf", {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="report.pdf"',
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const dir = tmpDir();
      const { handle, items } = fakeTurn(dir);
      const result = await onAttachFile(
        context(),
        { source: "https://93.184.216.34/redirect" },
        { activeTurns: new Map([["brain:owner-1", handle]]) },
      );
      expect(result).toMatchObject({ ok: true, kind: "file", name: "report.pdf", size: 10 });
      expect(items[0]?.data.toString()).toBe("remote-pdf");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("远程图片上限 25MB：超过报 TOO_LARGE", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              "content-type": "image/png",
              "content-length": String(REMOTE_IMAGE_MAX_BYTES + 1),
            },
          }),
      ),
    );
    try {
      const { handle } = fakeTurn(undefined);
      const result = await onAttachFile(
        context(),
        { source: "https://93.184.216.34/big.png" },
        { activeTurns: new Map([["brain:owner-1", handle]]) },
      );
      expect(result).toMatchObject({ ok: false, error: { code: "TOO_LARGE" } });
      expect(REMOTE_IMAGE_MAX_BYTES).toBe(25 * 1024 * 1024);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("远程文件默认上限 200MB：超过报 TOO_LARGE", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(REMOTE_MEDIA_MAX_BYTES + 1),
            },
          }),
      ),
    );
    try {
      const { handle } = fakeTurn(undefined);
      const result = await onAttachFile(
        context(),
        { source: "https://93.184.216.34/big.bin" },
        { activeTurns: new Map([["brain:owner-1", handle]]) },
      );
      expect(result).toMatchObject({ ok: false, error: { code: "TOO_LARGE" } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("远程地址拒绝本机/内网，重定向到内网也拒绝", async () => {
    const { handle } = fakeTurn(undefined);
    const activeTurns = new Map([["brain:owner-1", handle]]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(
        await onAttachFile(context(), { source: "http://127.0.0.1:8080/a.pdf" }, { activeTurns }),
      ).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_URL" } });
      fetchMock.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "http://10.0.0.1/a.pdf" } }),
      );
      expect(
        await onAttachFile(
          context(),
          { source: "https://93.184.216.34/redirect" },
          { activeTurns },
        ),
      ).toMatchObject({ ok: false, error: { code: "UNSUPPORTED_URL" } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("敏感图片不能通过「允许敏感文件」放行，也不进入待补发", async () => {
    const dir = tmpDir();
    const file = path.join(dir, ".env.png");
    fs.writeFileSync(file, "SECRET=1");
    const rememberPending = vi.fn();
    const turn = fakeTurn(dir);
    const result = await onAttachFile(
      context(),
      { source: file, kind: "image" },
      {
        activeTurns: new Map([["brain:owner-1", turn.handle]]),
        sensitiveAllow: { active: () => true, rememberPending },
      },
    );
    expect(result).toMatchObject({ ok: false, error: { code: "SENSITIVE_FILE" } });
    expect(rememberPending).not.toHaveBeenCalled();
    expect(turn.items).toHaveLength(0);
  });

  it("不支持的 URL 协议报 UNSUPPORTED_URL", async () => {
    const { handle } = fakeTurn(undefined);
    const deps = { activeTurns: new Map([["brain:owner-1", handle]]) };
    expect(
      await onAttachFile(context(), { source: "ftp://example.com/a.pdf" }, deps),
    ).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_URL" },
    });
  });
});
