import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkCliVersion,
  checkPackage,
  compareVersions,
  installTui,
  npmGlobalRoot,
  readInstalled,
  resolveTarget,
  TUI_PACKAGE,
  uninstallTui,
  type CommandRunner,
} from "./install.js";

const cleanups: string[] = [];
const target = resolveTarget();

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-tui-test-"));
  cleanups.push(dir);
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function writePackage(
  root: string,
  name: string,
  version: string,
  minCliVersion = "2.4.0",
  nested = true,
): void {
  const dir =
    name === TUI_PACKAGE
      ? path.join(root, TUI_PACKAGE)
      : nested
        ? path.join(root, TUI_PACKAGE, "node_modules", name)
        : path.join(root, name);
  writeJson(path.join(dir, "package.json"), {
    name,
    version,
    ...(name === TUI_PACKAGE ? { wemind: { minCliVersion } } : {}),
  });
  const bin = path.join(dir, "bin", target.binaryName);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function fakeNpm(calls: string[][], root: string): CommandRunner {
  return async (bin, args) => {
    calls.push([bin, ...args]);
    if (bin !== "npm") throw new Error(`unexpected ${bin}`);
    if (args[0] === "root") return { code: 0, stdout: `${root}\n`, stderr: "" };
    if (args[0] === "install") {
      writePackage(root, TUI_PACKAGE, "0.1.0");
      writePackage(root, target.packageName, "0.1.0");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "uninstall") {
      fs.rmSync(path.join(root, TUI_PACKAGE), { recursive: true, force: true });
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`unexpected npm ${args.join(" ")}`);
  };
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("global TUI installer", () => {
  it("installs exactly npm install -g @wemind/tui@latest", async () => {
    const root = tempRoot();
    const calls: string[][] = [];
    const installation = await installTui({ runner: fakeNpm(calls, root) });
    expect(calls).toEqual([
      ["npm", "install", "-g", "@wemind/tui@latest"],
      ["npm", "root", "-g"],
    ]);
    expect(installation.version).toBe("0.1.0");
    expect(installation.binary).toContain(target.binaryName);
    expect(installation.minCliVersion).toBe("2.4.0");
  });

  it("reads a hoisted platform package", async () => {
    const root = tempRoot();
    writePackage(root, TUI_PACKAGE, "0.1.0");
    writePackage(root, target.packageName, "0.1.0", "2.4.0", false);
    const installation = readInstalled(root);
    expect(installation?.binary).toContain(target.binaryName);
  });

  it("reports a missing platform package", async () => {
    const root = tempRoot();
    writePackage(root, TUI_PACKAGE, "0.1.0");
    const installation = readInstalled(root);
    expect(installation).not.toBeNull();
    expect(checkPackage(installation!)).toMatchObject({ ok: false });
  });

  it("rejects a TUI that needs a newer CLI", async () => {
    const root = tempRoot();
    writePackage(root, TUI_PACKAGE, "0.1.0");
    writePackage(root, target.packageName, "0.1.0");
    const installation = readInstalled(root)!;
    expect(checkCliVersion(installation, "2.3.0").ok).toBe(false);
    expect(checkCliVersion(installation, "2.4.0").ok).toBe(true);
  });

  it("compares versions", () => {
    expect(compareVersions("2.4.0", "2.3.9")).toBeGreaterThan(0);
    expect(compareVersions("2.4.0-beta.1", "2.4.0")).toBeLessThan(0);
    expect(compareVersions("0.1.0-beta.10", "0.1.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("v2.4.0", "2.4.0")).toBe(0);
  });

  it("rejects a platform package with a different version", async () => {
    const root = tempRoot();
    writePackage(root, TUI_PACKAGE, "0.1.0");
    writePackage(root, target.packageName, "0.2.0");
    const installation = readInstalled(root)!;
    expect(checkPackage(installation)).toMatchObject({ ok: false });
  });

  it("installs a local tgz without extra npm flags", async () => {
    const root = tempRoot();
    const file = path.join(root, "tui.tgz");
    fs.writeFileSync(file, "fake");
    const calls: string[][] = [];
    await installTui({ fromFile: file, runner: fakeNpm(calls, root) });
    expect(calls[0]).toEqual(["npm", "install", "-g", file]);
  });

  it("rejects a missing --from-file", async () => {
    await expect(installTui({ fromFile: "/nope/tui.tgz" })).rejects.toThrow("找不到安装包");
  });

  it("runs npm uninstall -g", async () => {
    const root = tempRoot();
    writePackage(root, TUI_PACKAGE, "0.1.0");
    const calls: string[][] = [];
    await uninstallTui(fakeNpm(calls, root));
    expect(calls).toEqual([["npm", "uninstall", "-g", "@wemind/tui"]]);
  });

  it("resolves npm global root from the last line", async () => {
    const root = tempRoot();
    await expect(
      npmGlobalRoot(async () => ({ code: 0, stdout: `warning\n${root}\n`, stderr: "" })),
    ).resolves.toBe(root);
  });
});
