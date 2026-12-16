import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { scheduleApply } from "./apply-scheduler.js";
import type { ApplyPlan } from "./apply-plan.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-apply-scheduler-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function plan(): ApplyPlan {
  return {
    version: 1,
    id: "rebuild-20260101-000000-abc123",
    kind: "rebuild",
    createdAt: Date.now(),
    delaySec: 30,
    force: false,
    nodePath: process.execPath,
    cliPath: "cli.js",
    restart: true,
    runningHint: [],
  };
}

describe("scheduleApply", () => {
  it("writes a Windows task script and runs create → run → delete", () => {
    const root = tempDir();
    const calls: string[][] = [];
    const result = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      {
        platform: "win32",
        root,
        run: (bin, args) => {
          calls.push([bin, ...args]);
          return { ok: true, out: "" };
        },
      },
    );
    expect(result.ok).toBe(true);
    const script = fs.readFileSync(path.join(root, "apply", plan().id, "run.cmd"), "utf8");
    expect(script).toContain("run.mjs");
    const runner = fs.readFileSync(path.join(root, "apply", plan().id, "run.mjs"), "utf8");
    expect(runner).toContain("_apply");
    const config = JSON.parse(
      fs.readFileSync(path.join(root, "apply", plan().id, "run.json"), "utf8"),
    ) as { root: string; id: string; env: Record<string, string> };
    expect(config.root).toBe(root);
    expect(config.id).toBe(plan().id);
    expect(config.env.WEMIND_HOME).toBe(root);
    expect(calls.map((c) => c[1])).toEqual(["/create", "/run", "/delete"]);
  });

  it("fails when Windows task creation fails", () => {
    const root = tempDir();
    const result = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      {
        platform: "win32",
        root,
        run: () => ({ ok: false, out: "拒绝访问" }),
      },
    );
    expect(result.ok).toBe(false);
    expect(result.msg).toContain("登记计划任务失败");
  });

  it("uses systemd-run on Linux and falls back to detached", () => {
    const root = tempDir();
    const ok = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      {
        platform: "linux",
        root,
        run: () => ({ ok: true, out: "" }),
      },
    );
    expect(ok.ok).toBe(true);
    expect(ok.msg).toContain("systemd");

    const spawnDetached = vi.fn(() => true);
    const fallback = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      {
        platform: "linux",
        root,
        run: () => ({ ok: false, out: "no bus" }),
        spawnDetached,
      },
    );
    expect(fallback.ok).toBe(true);
    expect(spawnDetached).toHaveBeenCalledOnce();
  });

  it("returns failure when no detached process can be created", () => {
    const root = tempDir();
    const result = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      { platform: "darwin", root, spawnDetached: () => false },
    );
    expect(result.ok).toBe(false);
    expect(result.msg).toContain("_apply rebuild-20260101-000000-abc123");
  });
});
