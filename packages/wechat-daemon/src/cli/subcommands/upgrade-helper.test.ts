import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import type { TuiInstallation } from "../../tui/install.js";
import { buildUpgradeHelperScript, type UpgradeOptions } from "./upgrade.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-upgrade-helper-"));
  tempDirs.push(dir);
  return dir;
}

function writeBin(dir: string, name: string, body: string): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o755);
}

function installFakeBins(
  root: string,
  failNpm: boolean,
): { bin: string; calls: string; cli: string } {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const calls = path.join(root, "calls.txt");
  const cli = path.join(bin, "wemind.js");
  fs.writeFileSync(
    cli,
    `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(calls)}, "wemind " + process.argv.slice(2).join(" ") + "\\n");\n`,
  );

  if (process.platform === "win32") {
    writeBin(
      bin,
      "npm.cmd",
      `@echo off\r\necho npm %*>>"${calls}"\r\n${failNpm ? "exit /b 1\r\n" : "exit /b 0\r\n"}`,
    );
    writeBin(bin, "wemind.cmd", `@echo off\r\necho wemind %*>>"${calls}"\r\nexit /b 0\r\n`);
  } else {
    writeBin(
      bin,
      "npm",
      `#!/bin/sh\nprintf 'npm %s\\n' "$*" >> "${calls}"\n${failNpm ? "exit 1\n" : "exit 0\n"}`,
    );
    writeBin(bin, "wemind", `#!/bin/sh\nprintf 'wemind %s\\n' "$*" >> "${calls}"\nexit 0\n`);
  }
  return { bin, calls, cli };
}

async function runHelper(
  root: string,
  failNpm: boolean,
): Promise<{ code: number; calls: string; log: string }> {
  const { bin, calls, cli } = installFakeBins(root, failNpm);
  const log = path.join(root, "upgrade.log");
  const opts: UpgradeOptions = { tag: "beta", yes: true, restart: true, dryRun: false };
  const tui = {} as TuiInstallation;
  const script = path.join(root, "helper.mjs");
  fs.writeFileSync(script, buildUpgradeHelperScript(opts, ["a", "b"], tui, log, cli));
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
  };
  let code = 0;
  try {
    await execFileAsync(process.execPath, [script], { env, timeout: 8000 });
  } catch (error) {
    code = (error as { code?: number }).code ?? 1;
  }
  return {
    code,
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "",
    log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "",
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("wemind upgrade helper", () => {
  it("installs CLI + TUI and restarts only the recorded accounts", async () => {
    const root = tempDir();
    const result = await runHelper(root, false);
    expect(result.code).toBe(0);
    const lines = result.calls.trim().split(/\r?\n/);
    expect(lines).toEqual([
      "npm install -g @wemind/cli@beta",
      "npm install -g @wemind/tui@beta",
      "wemind start a",
      "wemind start b",
    ]);
    expect(result.log).toContain("开始升级");
    expect(result.log).toContain("升级完成");
    expect(result.log).toContain("全部完成");
  }, 15000);

  it("restarts daemons when npm fails", async () => {
    const root = tempDir();
    const result = await runHelper(root, true);
    expect(result.code).not.toBe(0);
    expect(result.calls).toContain("wemind start a");
    expect(result.log).toContain("原 daemon 已恢复");
  }, 15000);
});
