import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  recoverStaleApply,
  restoreRebuildPackages,
  swapRebuildPackages,
} from "./apply-orchestrator.js";
import {
  applyLockPath,
  readApplyLock,
  readApplyStatus,
  writeApplyPlan,
  writeApplyStatus,
  type ApplyPackage,
  type ApplyPlan,
  type ApplyStatus,
} from "./apply-plan.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-apply-swap-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function packageTree(root: string, name: string, entry: string): ApplyPackage {
  const dir = path.join(root, name);
  const dist = path.join(dir, "dist");
  const staged = path.join(dir, ".dist.next");
  const backup = path.join(dir, ".dist.prev");
  fs.mkdirSync(dist, { recursive: true });
  fs.mkdirSync(staged, { recursive: true });
  fs.writeFileSync(path.join(dist, entry), "old", "utf8");
  fs.writeFileSync(path.join(staged, entry), "new", "utf8");
  return { name, dir, distDir: dist, stagedDir: staged, backupDir: backup, hadDist: true };
}

describe("rebuild package swap", () => {
  it("replaces every package dist and can restore the backups", () => {
    const root = tempDir();
    const daemon = packageTree(root, "wechat-daemon", "cli.js");
    const mcp = packageTree(root, "wechat-mcp", "index.js");
    const packages = [daemon, mcp];

    swapRebuildPackages(packages);
    expect(fs.readFileSync(path.join(daemon.distDir, "cli.js"), "utf8")).toBe("new");
    expect(fs.readFileSync(path.join(mcp.distDir, "index.js"), "utf8")).toBe("new");
    expect(fs.existsSync(daemon.stagedDir)).toBe(false);

    expect(restoreRebuildPackages(packages)).toEqual([]);
    expect(fs.readFileSync(path.join(daemon.distDir, "cli.js"), "utf8")).toBe("old");
    expect(fs.readFileSync(path.join(mcp.distDir, "index.js"), "utf8")).toBe("old");
    expect(fs.existsSync(daemon.backupDir)).toBe(false);
  });

  it("does not modify any dist when a staged build is incomplete", () => {
    const root = tempDir();
    const daemon = packageTree(root, "wechat-daemon", "cli.js");
    const broken = packageTree(root, "wechat-mcp", "index.js");
    fs.rmSync(path.join(broken.stagedDir, "index.js"));

    expect(() => swapRebuildPackages([daemon, broken])).toThrow("新构建缺少入口文件");
    expect(fs.readFileSync(path.join(daemon.distDir, "cli.js"), "utf8")).toBe("old");
    expect(fs.readFileSync(path.join(broken.distDir, "index.js"), "utf8")).toBe("old");
  });

  it("restores a partially swapped tree and leaves untouched packages alone", () => {
    const root = tempDir();
    const swapped = packageTree(root, "wechat-daemon", "cli.js");
    const untouched = packageTree(root, "wechat-mcp", "index.js");

    // 模拟第一个包已换上新 dist（backup 存在），第二个包尚未动（backup 不存在，staged 仍在）。
    fs.renameSync(swapped.distDir, swapped.backupDir);
    fs.renameSync(swapped.stagedDir, swapped.distDir);
    const errors = restoreRebuildPackages([swapped, untouched]);
    expect(errors).toEqual([]);
    expect(fs.readFileSync(path.join(swapped.distDir, "cli.js"), "utf8")).toBe("old");
    expect(fs.readFileSync(path.join(untouched.distDir, "index.js"), "utf8")).toBe("old");
    expect(fs.existsSync(untouched.stagedDir)).toBe(true);
  });
});

describe("stale apply recovery", () => {
  it("clears a dead lock left after stopping and marks it failed", async () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-rec123";
    const now = Date.now();
    const plan: ApplyPlan = {
      version: 1,
      id,
      kind: "rebuild",
      createdAt: now,
      delaySec: 0,
      force: false,
      nodePath: process.execPath,
      cliPath: "cli.js",
      restart: true,
      runningHint: [],
      packages: [],
    };
    writeApplyPlan(plan, root);
    const status: ApplyStatus = {
      id,
      kind: "rebuild",
      state: "stopping",
      createdAt: now,
      updatedAt: now,
      message: "stopping",
      errors: [],
      details: { running: [], stopped: [] },
    };
    writeApplyStatus(status, root);
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: now }),
    );

    const msg = await recoverStaleApply(root);
    expect(msg).toContain("已自动恢复");
    expect(readApplyLock(root)).toBeNull();
    const after = readApplyStatus(id, root);
    expect(after?.state).toBe("failed");
    expect(after?.rolledBack).toBe(true);
  });

  it("restores real swapped files from a swapping status and clears the lock", async () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-rec456";
    const pkg = packageTree(root, "wechat-daemon", "cli.js");
    swapRebuildPackages([pkg], id);
    expect(fs.readFileSync(path.join(pkg.distDir, "cli.js"), "utf8")).toBe("new");
    const now = Date.now();
    const plan: ApplyPlan = {
      version: 1,
      id,
      kind: "rebuild",
      createdAt: now,
      delaySec: 0,
      force: false,
      nodePath: process.execPath,
      cliPath: "cli.js",
      restart: true,
      runningHint: [],
      packages: [pkg],
    };
    writeApplyPlan(plan, root);
    writeApplyStatus(
      {
        id,
        kind: "rebuild",
        state: "swapping",
        createdAt: now,
        updatedAt: now,
        message: "swapping",
        errors: [],
        details: { running: [], stopped: [] },
      },
      root,
    );
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: now }),
    );

    const msg = await recoverStaleApply(root);
    expect(msg).toContain("已自动恢复");
    expect(fs.readFileSync(path.join(pkg.distDir, "cli.js"), "utf8")).toBe("old");
    expect(readApplyStatus(id, root)?.rolledBack).toBe(true);
    expect(readApplyLock(root)).toBeNull();
  });

  it("keeps the lock and marks recoveryRequired when file restore fails", async () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-rec789";
    const pkg = packageTree(root, "wechat-daemon", "cli.js");
    // 模拟外部工具替换了文件但没有本轮归属标记：保守恢复必须拒绝覆盖并保留锁。
    fs.renameSync(pkg.distDir, pkg.backupDir);
    fs.renameSync(pkg.stagedDir, pkg.distDir);
    const now = Date.now();
    writeApplyPlan(
      {
        version: 1,
        id,
        kind: "rebuild",
        createdAt: now,
        delaySec: 0,
        force: false,
        nodePath: process.execPath,
        cliPath: "cli.js",
        restart: true,
        runningHint: [],
        packages: [pkg],
      },
      root,
    );
    writeApplyStatus(
      {
        id,
        kind: "rebuild",
        state: "swapping",
        createdAt: now,
        updatedAt: now,
        message: "swapping",
        errors: [],
        details: { running: [], stopped: [] },
      },
      root,
    );
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: now }),
    );

    const msg = await recoverStaleApply(root);
    expect(msg).toContain("恢复不完整");
    expect(fs.readFileSync(path.join(pkg.distDir, "cli.js"), "utf8")).toBe("new");
    const after = readApplyStatus(id, root);
    expect(after?.rolledBack).toBe(false);
    expect(after?.recoveryRequired).toBe(true);
    expect(readApplyLock(root)?.id).toBe(id);
  });

  it("does not release a lock when terminal status says rollback is incomplete", async () => {
    const root = tempDir();
    const id = "rebuild-20260101-000000-rec000";
    const now = Date.now();
    writeApplyStatus(
      {
        id,
        kind: "rebuild",
        state: "failed",
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
        message: "failed",
        errors: ["x"],
        rolledBack: false,
      },
      root,
    );
    fs.writeFileSync(
      applyLockPath(root),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: now }),
    );
    const msg = await recoverStaleApply(root);
    expect(msg).toContain("恢复未完成");
    expect(readApplyLock(root)?.id).toBe(id);
  });
});
