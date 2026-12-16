import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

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
