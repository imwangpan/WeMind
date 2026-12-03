import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  install,
  isInstalled,
  prune,
  remove,
  removeAll,
  resolveTarget,
  status,
  tuiBinaryPath,
  type CommandRunner,
} from "./install.js";

const cleanups: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-tui-test-"));
  cleanups.push(dir);
  return dir;
}

function writeBinary(bin: string): void {
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

const target = resolveTarget("linux", "x64");

function fakeNpmRunner(): CommandRunner {
  return async (bin, args) => {
    if (bin !== "npm" || args[0] !== "install") throw new Error(`unexpected ${bin} ${args[0]}`);
    const prefix = args[args.indexOf("--prefix") + 1];
    const spec = args[args.length - 1];
    const version = spec.slice(spec.lastIndexOf("@") + 1);
    writeBinary(path.join(prefix, "node_modules", target.packageName, "bin", target.binaryName));
    void version;
    return { code: 0, stdout: "", stderr: "" };
  };
}

afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("TUI installer", () => {
  it("installs into a versioned cache and writes a manifest", async () => {
    const root = tempRoot();
    const result = await install("2.3.0", {
      root,
      runner: fakeNpmRunner(),
      platform: "linux",
      arch: "x64",
    });
    expect(result.alreadyInstalled).toBe(false);
    expect(result.binary).toBe(tuiBinaryPath("2.3.0", target, root));
    expect(fs.existsSync(result.binary)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      manifestVersion: 1,
      package: "@wemind/tui-linux-x64",
      version: "2.3.0",
      platform: "linux",
      arch: "x64",
    });
    expect(fs.existsSync(path.join(root, "tui", "current.json"))).toBe(true);
  });

  it("returns early when the version is already installed", async () => {
    const root = tempRoot();
    await install("2.3.0", { root, runner: fakeNpmRunner(), platform: "linux", arch: "x64" });
    const result = await install("2.3.0", {
      root,
      runner: fakeNpmRunner(),
      platform: "linux",
      arch: "x64",
    });
    expect(result.alreadyInstalled).toBe(true);
  });

  it("installs from a local tgz when npm is unavailable", async () => {
    const root = tempRoot();
    const file = path.join(root, "tui.tgz");
    fs.writeFileSync(file, "fake tgz");
    const runner: CommandRunner = async (bin, args) => {
      if (bin === "npm") {
        throw Object.assign(new Error("npm not found"), { code: "ENOENT" });
      }
      if (bin === "tar") {
        const temp = args[args.indexOf("-C") + 1];
        writeBinary(path.join(temp, "package", "bin", target.binaryName));
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected ${bin}`);
    };
    const result = await install("2.3.0", {
      root,
      fromFile: file,
      runner,
      platform: "linux",
      arch: "x64",
    });
    expect(fs.existsSync(result.binary)).toBe(true);
    expect(result.manifest.sha512).toMatch(/^[0-9a-f]{128}$/);
  });

  it("prunes old versions and removes all", async () => {
    const root = tempRoot();
    const runner = fakeNpmRunner();
    await install("2.1.0", { root, runner, platform: "linux", arch: "x64" });
    await install("2.2.0", { root, runner, platform: "linux", arch: "x64" });
    await install("2.3.0", { root, runner, platform: "linux", arch: "x64" });
    expect(status(root)).toHaveLength(3);
    const pruned = prune(1, root);
    expect(pruned.removed).toEqual(["2.1.0", "2.2.0"]);
    expect(status(root).map((row) => row.version)).toEqual(["2.3.0"]);
    expect(isInstalled("2.1.0", target, root)).toBe(false);
    const removed = removeAll(root);
    expect(removed.removed).toEqual(["2.3.0"]);
    expect(status(root)).toHaveLength(0);
  });

  it("removes one version without touching the others", async () => {
    const root = tempRoot();
    const runner = fakeNpmRunner();
    await install("2.2.0", { root, runner, platform: "linux", arch: "x64" });
    await install("2.3.0", { root, runner, platform: "linux", arch: "x64" });
    const result = remove("2.2.0", root);
    expect(result.removed).toEqual(["2.2.0"]);
    expect(status(root).map((row) => row.version)).toEqual(["2.3.0"]);
  });
});
