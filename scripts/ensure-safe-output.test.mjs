import path from "node:path";
import { describe, expect, it } from "vitest";

import { commandMatchesDist } from "./ensure-safe-output.mjs";

describe("ensure-safe-output command matching", () => {
  const dist = path.resolve("packages/wechat-daemon/dist");
  const dists = [dist, path.resolve("packages/wechat-mcp/dist")];

  it("matches absolute and relative paths within dist", () => {
    expect(commandMatchesDist(`node "${path.join(dist, "cli.js")}" daemon`, dists)).toBe(true);
    expect(commandMatchesDist("node packages/wechat-daemon/dist/cli.js daemon", dists)).toBe(true);
    expect(commandMatchesDist("node ./dist/cli.js", dists)).toBe(true);
  });

  it("does not false-match sibling directories or source files", () => {
    expect(commandMatchesDist("node packages/wechat-daemon/dist-old/cli.js daemon", dists)).toBe(
      false,
    );
    expect(commandMatchesDist("node packages/wechat-daemon/src/cli.ts --watch", dists)).toBe(false);
    expect(commandMatchesDist("node scripts/build.mjs", dists)).toBe(false);
  });

  it("handles quoted arguments and --flag=path forms", () => {
    expect(
      commandMatchesDist(`node --import="${path.join(dist, "hook.js")}" other.js`, dists),
    ).toBe(true);
    expect(commandMatchesDist("node other.js --out=/tmp/not-dist", dists)).toBe(false);
  });
});
