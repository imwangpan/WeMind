import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FileLockTimeoutError, withFileLock, withFileLockAsync } from "./file-lock.js";

const dirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-lock-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("withFileLock（跨进程读-改-写串行）", () => {
  it("执行后释放锁文件；回调抛错也释放", () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    expect(withFileLock(lock, () => "ok", { subject: "测试文件" })).toBe("ok");
    expect(fs.existsSync(lock)).toBe(false);
    expect(() =>
      withFileLock(
        lock,
        () => {
          throw new Error("boom");
        },
        { subject: "测试文件" },
      ),
    ).toThrow("boom");
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("陈旧锁（超过 staleMs）自动清理，不误报占用", () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    fs.writeFileSync(lock, "stale", "utf-8");
    const old = Date.now() / 1000 - 60;
    fs.utimesSync(lock, old, old);
    expect(withFileLock(lock, () => "ok", { waitMs: 100, staleMs: 1000 })).toBe("ok");
  });

  it("释放时只删自己的锁：锁已被别人接管就不动", () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    withFileLock(lock, () => {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
    });
    expect(fs.existsSync(lock)).toBe(true);
  });

  it("未过期的锁等不到 → 明确报错，不退化成无锁写", () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    fs.writeFileSync(lock, "held", "utf-8");
    expect(() =>
      withFileLock(lock, () => "never", { waitMs: 120, subject: "登录者白名单" }),
    ).toThrow(/登录者白名单正被另一个 wemind 进程修改/);
    expect(fs.existsSync(lock)).toBe(true); // 不是我们持有的锁，不能替别人删
  });
});

describe("withFileLockAsync（异步等待不阻塞事件循环）", () => {
  it("执行后释放；回调抛错也释放", async () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    await expect(withFileLockAsync(lock, async () => "ok", { subject: "测试文件" })).resolves.toBe(
      "ok",
    );
    expect(fs.existsSync(lock)).toBe(false);
    await expect(
      withFileLockAsync(
        lock,
        async () => {
          throw new Error("boom");
        },
        { subject: "测试文件" },
      ),
    ).rejects.toThrow("boom");
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("并发调用串行执行，不会用旧快照互相覆盖", async () => {
    const lock = path.join(tmpDir(), "counter.lock");
    let value = 0;
    await Promise.all(
      Array.from({ length: 12 }, () =>
        withFileLockAsync(
          lock,
          async () => {
            const cur = value;
            await new Promise((r) => setTimeout(r, 1));
            value = cur + 1;
          },
          { timeoutMs: 5000 },
        ),
      ),
    );
    expect(value).toBe(12);
  });

  it("未过期的锁等不到 → 抛 FileLockTimeoutError，锁文件留给持有者", async () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    fs.writeFileSync(lock, "held", "utf-8");
    const err = await withFileLockAsync(lock, async () => "never", {
      timeoutMs: 120,
      subject: "登录者白名单",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FileLockTimeoutError);
    expect((err as Error).message).toMatch(/登录者白名单正被另一个 wemind 进程修改/);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it("等待期间事件循环仍在跑（setTimeout 能按时触发）", async () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    fs.writeFileSync(lock, "held", "utf-8");
    let ticked = false;
    const timer = setTimeout(() => {
      ticked = true;
    }, 20);
    await withFileLockAsync(lock, async () => "never", { timeoutMs: 150 }).catch(() => null);
    clearTimeout(timer);
    expect(ticked).toBe(true);
  });

  it("陈旧锁自动清理；与同步版共用同一把锁", async () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    fs.writeFileSync(lock, "stale", "utf-8");
    const old = Date.now() / 1000 - 60;
    fs.utimesSync(lock, old, old);
    await expect(
      withFileLockAsync(lock, async () => "ok", { timeoutMs: 500, staleMs: 1000 }),
    ).resolves.toBe("ok");

    await withFileLockAsync(lock, async () => {
      expect(() => withFileLock(lock, () => "x", { waitMs: 80 })).toThrow(/正被另一个/);
    });
  });

  it("释放时只删自己的锁：锁已被别人接管就不动", async () => {
    const lock = path.join(tmpDir(), "x.json.lock");
    await withFileLockAsync(lock, async () => {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
    });
    expect(fs.existsSync(lock)).toBe(true);
  });
});
