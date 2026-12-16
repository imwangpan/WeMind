import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { claimApplyNotice, writeApplyNotice } from "../shared/apply-notice.js";
import {
  acquireApplyLock,
  adoptApplyLock,
  applyLockIsActive,
  applyLockPath,
  formatApplyStatus,
  newApplyId,
  pruneApplyDirs,
  readApplyLock,
  releaseApplyLock,
  releaseRunnerClaim,
  statusPath,
  tryClaimRunner,
  writeApplyPlan,
  writeApplyStatus,
  type ApplyStatus,
} from "./apply-plan.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-apply-plan-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const status = (id: string, state: ApplyStatus["state"], message: string = state): ApplyStatus => ({
  id,
  kind: "rebuild",
  state,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  message,
  errors: [],
});

describe("apply lock / status", () => {
  it("creates a lock and only the owner can adopt/release it", () => {
    const root = tempDir();
    const id = newApplyId("rebuild");
    acquireApplyLock("rebuild", id, root);
    expect(readApplyLock(root)?.id).toBe(id);
    expect(applyLockIsActive(root)).toBe(true);

    adoptApplyLock(id, "rebuild", root);
    expect(readApplyLock(root)?.pid).toBe(process.pid);

    releaseApplyLock("other-id", root);
    expect(applyLockIsActive(root)).toBe(true);
    releaseApplyLock(id, root);
    expect(readApplyLock(root)).toBeNull();
  });

  it("keeps the lock active while a scheduled job has not finished", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-abc123";
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: Date.now() }),
    );
    writeApplyStatus(status(id, "scheduled"), root);
    expect(applyLockIsActive(root)).toBe(true);

    writeApplyStatus({ ...status(id, "waiting"), updatedAt: Date.now() - 11 * 60 * 1000 }, root);
    expect(applyLockIsActive(root)).toBe(false);
  });

  it("keeps a live owner's lock active even after three hours", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-old001";
    fs.mkdirSync(path.dirname(applyLockPath(root)), { recursive: true });
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({
        id,
        pid: process.pid,
        kind: "rebuild",
        createdAt: Date.now() - 4 * 60 * 60 * 1000,
      }),
    );
    writeApplyStatus(
      { ...status(id, "scheduled"), updatedAt: Date.now() - 4 * 60 * 60 * 1000 },
      root,
    );
    expect(applyLockIsActive(root)).toBe(true);
  });

  it("keeps the lock while the live owner is still cleaning up after writing a terminal status", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-live00";
    fs.mkdirSync(path.dirname(applyLockPath(root)), { recursive: true });
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: process.pid, kind: "rebuild", createdAt: Date.now() }),
    );
    writeApplyStatus({ ...status(id, "success"), finishedAt: Date.now() }, root);
    expect(applyLockIsActive(root)).toBe(true);
  });

  it("treats an empty/corrupted lock file as active and refuses to overwrite it", () => {
    const root = tempDir();
    fs.mkdirSync(path.dirname(applyLockPath(root)), { recursive: true });
    fs.writeFileSync(applyLockPath(root), "");
    expect(readApplyLock(root)).toBeNull();
    expect(applyLockIsActive(root)).toBe(true);
    expect(() => acquireApplyLock("rebuild", "new-id", root)).toThrow(/更新锁文件损坏或为空/);
    expect(fs.readFileSync(applyLockPath(root), "utf8")).toBe("");
  });

  it("does not adopt a lock owned by another id", () => {
    const root = tempDir();
    const id = newApplyId("rebuild");
    acquireApplyLock("rebuild", id, root);
    expect(() => adoptApplyLock("other-id", "rebuild", root)).toThrow(/更新锁不属于本次计划/);
    expect(readApplyLock(root)?.id).toBe(id);
  });

  it("keeps the lock when status says rollback is incomplete", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-bad001";
    fs.mkdirSync(path.dirname(applyLockPath(root)), { recursive: true });
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: Date.now() }),
    );
    writeApplyStatus({ ...status(id, "failed"), finishedAt: Date.now(), rolledBack: false }, root);
    expect(applyLockIsActive(root)).toBe(true);
    expect(formatApplyStatus(root)).toContain("需要人工检查恢复");
  });

  it("falls back when rename over an existing status file fails and restores on failure", () => {
    const root = tempDir();
    const id = newApplyId("rebuild");
    writeApplyStatus(status(id, "scheduled", "old"), root);
    const realRename = fs.renameSync.bind(fs);
    let calls = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((oldPath, newPath) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realRename(oldPath, newPath);
    });
    try {
      writeApplyStatus(status(id, "success", "new"), root);
      expect(JSON.parse(fs.readFileSync(statusPath(id, root), "utf8")).state).toBe("success");
      expect(fs.existsSync(`${statusPath(id, root)}.bak`)).toBe(false);

      calls = 0;
      let renames = 0;
      spy.mockImplementation((oldPath, newPath) => {
        renames += 1;
        // 1 主 rename 失败；2 原文件挪备份成功；3 新文件换入失败；4 备份挪回成功。
        if (renames === 1 || renames === 3) {
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        }
        return realRename(oldPath, newPath);
      });
      expect(() => writeApplyStatus(status(id, "failed", "broken"), root)).toThrow();
      expect(JSON.parse(fs.readFileSync(statusPath(id, root), "utf8")).state).toBe("success");
    } finally {
      spy.mockRestore();
    }
  });

  it("formats the latest status and prunes old apply directories", () => {
    const root = tempDir();
    const id = newApplyId("upgrade");
    acquireApplyLock("upgrade", id, root);
    const plan = {
      version: 1 as const,
      id,
      kind: "upgrade" as const,
      createdAt: Date.now(),
      delaySec: 30,
      force: false,
      nodePath: process.execPath,
      cliPath: "cli.js",
      restart: true,
      runningHint: [],
    };
    writeApplyPlan(plan, root);
    const current = status(id, "scheduled", "已排期");
    writeApplyStatus(current, root);

    expect(formatApplyStatus(root)).toContain("最近一次更新");
    expect(formatApplyStatus(root)).toContain("已排期");

    const oldId = "upgrade-20200101-000000-old123";
    writeApplyStatus(
      { ...status(oldId, "success"), createdAt: 1, updatedAt: 1, finishedAt: 1 },
      root,
    );
    const oldDir = path.join(root, "apply", oldId);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldDir, eightDaysAgo, eightDaysAgo);
    pruneApplyDirs(root, id);
    expect(fs.existsSync(oldDir)).toBe(false);
    expect(fs.existsSync(path.join(root, "apply", id))).toBe(true);
  });
});

describe("apply notice", () => {
  it("can be claimed once and requires non-empty text", () => {
    const dir = tempDir();
    writeApplyNotice(dir, "更新完成", "id-1");
    expect(claimApplyNotice(dir)?.text).toBe("更新完成");
    expect(claimApplyNotice(dir)).toBeNull();

    writeApplyNotice(dir, "   ", "id-2");
    expect(claimApplyNotice(dir)).toBeNull();
  });

  it("preserves retry attempts across claim", () => {
    const dir = tempDir();
    writeApplyNotice(dir, "更新完成", "id-1", "u1", 2);
    expect(claimApplyNotice(dir)?.attempts).toBe(2);
  });
});

describe("runner claim", () => {
  it("allows only one runner to claim an apply id", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-run123";
    expect(tryClaimRunner(id, root, process.pid)).toBe(true);
    expect(tryClaimRunner(id, root, process.pid)).toBe(false);
    releaseRunnerClaim(id, root);
    expect(tryClaimRunner(id, root, process.pid)).toBe(true);
    releaseRunnerClaim(id, root);
  });

  it("takes over a claim left by a dead process", () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-dead01";
    // 先创建目录与陈旧认领文件
    expect(tryClaimRunner(id, root, 999999)).toBe(true);
    expect(tryClaimRunner(id, root, process.pid)).toBe(true);
    releaseRunnerClaim(id, root);
  });
});
