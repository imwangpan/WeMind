import { spawnSync } from "node:child_process";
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
    expect(config.env.TEST_RANDOM_SECRET).toBeUndefined();
    expect(calls.map((c) => c[1])).toEqual(["/create", "/run", "/delete"]);
  });

  it("writes the Windows script with code page 65001 even under a Chinese path", () => {
    const root = path.join(tempDir(), "中文目录");
    fs.mkdirSync(root, { recursive: true });
    const result = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      { platform: "win32", root, run: () => ({ ok: true, out: "" }) },
    );
    expect(result.ok).toBe(true);
    const script = fs.readFileSync(path.join(root, "apply", plan().id, "run.cmd"), "utf8");
    expect(script).toContain("chcp 65001");
  });

  it("cleans runner files when scheduling fails", () => {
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
    const dir = path.join(root, "apply", plan().id);
    expect(fs.existsSync(path.join(dir, "run.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "run.mjs"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "run.cmd"))).toBe(false);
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

  it("cleans config and self when run.json is unreadable", () => {
    const root = tempDir();
    const scheduled = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: "cli.js", root },
      { platform: "linux", root, run: () => ({ ok: true, out: "" }) },
    );
    expect(scheduled.ok).toBe(true);
    const dir = path.join(root, "apply", plan().id);
    fs.writeFileSync(path.join(dir, "run.json"), "{broken", "utf8");
    const run = spawnSync(process.execPath, [path.join(dir, "run.mjs")], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(fs.existsSync(path.join(dir, "run.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "run.mjs"))).toBe(false);
  });

  it("does not clear the lock when the orchestrator exits abnormally, and runs recovery once", () => {
    const root = tempDir();
    const id = plan().id;
    const dir = path.join(root, "apply", id);
    fs.mkdirSync(dir, { recursive: true });
    const countFile = path.join(root, "calls.txt");
    const fakeCli = path.join(root, "fake-cli.mjs");
    fs.writeFileSync(
      fakeCli,
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(countFile)}, process.argv.slice(2).join(" ") + "\\n");\nprocess.exit(1);\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(root, "apply.lock"),
      JSON.stringify({ id, pid: 999999, kind: "rebuild", createdAt: Date.now() }),
    );
    const scheduled = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: fakeCli, root },
      { platform: "linux", root, run: () => ({ ok: true, out: "" }) },
    );
    expect(scheduled.ok).toBe(true);
    const run = spawnSync(process.execPath, [path.join(dir, "run.mjs")], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(run.status).toBe(1);
    expect(fs.existsSync(path.join(root, "apply.lock"))).toBe(true);
    expect(fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/)).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, "run.json"))).toBe(false);
  });

  it("runs the orchestrator from the configured cwd", () => {
    const root = tempDir();
    const project = tempDir();
    const cwdFile = path.join(root, "cwd.txt");
    const fakeCli = path.join(root, "fake-cli.mjs");
    fs.writeFileSync(
      fakeCli,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(cwdFile)}, process.cwd(), "utf8");\nprocess.exit(0);\n`,
      "utf8",
    );
    const scheduled = scheduleApply(
      plan(),
      { nodePath: process.execPath, cliPath: fakeCli, root, cwd: project },
      { platform: "linux", root, run: () => ({ ok: true, out: "" }) },
    );
    expect(scheduled.ok).toBe(true);
    const dir = path.join(root, "apply", plan().id);
    const config = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")) as {
      cwd: string;
    };
    expect(config.cwd).toBe(project);
    const run = spawnSync(process.execPath, [path.join(dir, "run.mjs")], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(cwdFile, "utf8")).toBe(path.resolve(project));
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
    const dir = path.join(root, "apply", plan().id);
    expect(fs.existsSync(path.join(dir, "run.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "run.mjs"))).toBe(false);
  });
});
