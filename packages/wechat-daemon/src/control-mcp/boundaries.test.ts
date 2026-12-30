import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_SRC = path.resolve(ROOT, "..");

function filesIn(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(full);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [full] : [];
  });
}

function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, "utf-8");
  const found: string[] = [];
  for (const match of text.matchAll(/(?:from\s+|import\()["']([^"']+)["']/g)) {
    found.push(match[1]!);
  }
  return found;
}

describe("control-mcp module boundaries", () => {
  it("client 不依赖 daemon 内部状态，也不依赖 server", () => {
    const files = filesIn(path.join(ROOT, "client"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const spec of importsOf(file)) {
        expect(spec, `${path.relative(ROOT, file)} -> ${spec}`).not.toMatch(
          /^\.\.\/(server|tasks|agents|acp|daemon)\//,
        );
        expect(spec, `${path.relative(ROOT, file)} -> ${spec}`).not.toBe("../../index.js");
      }
    }
  });

  it("server 不依赖 client", () => {
    const files = filesIn(path.join(ROOT, "server"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      for (const spec of importsOf(file)) {
        expect(spec, `${path.relative(ROOT, file)} -> ${spec}`).not.toMatch(/^\.\.\/client\//);
      }
    }
  });

  it("shared 只放契约与说明（账号无关工具实现明确为准许的共享例外），不依赖两端实现", () => {
    const files = filesIn(path.join(ROOT, "shared"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      if (path.basename(file) === "account-free-tools.ts") continue;
      for (const spec of importsOf(file)) {
        expect(spec, `${path.relative(ROOT, file)} -> ${spec}`).not.toMatch(
          /^\.\.\/(server|client)\//,
        );
        expect(spec, `${path.relative(ROOT, file)} -> ${spec}`).not.toMatch(/^\.\.\/\.\.\//);
      }
    }
  });

  it("CLI 按需加载 client proxy，daemon 启动不加载 MCP client", () => {
    const cli = fs.readFileSync(
      path.join(DAEMON_SRC, "cli/subcommands/cli-control-mcp.ts"),
      "utf-8",
    );
    expect(cli).toContain('await import("../../control-mcp/client/hub-proxy.js")');
    expect(cli).not.toContain('from "../../control-mcp/client/hub-proxy.js"');
  });
});
