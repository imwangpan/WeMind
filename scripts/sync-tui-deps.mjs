#!/usr/bin/env node
// 平台包不在 workspace 里，npm version 不会改 optionalDependencies；发布前必须按元包版本同步。
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const file = path.join(root, "packages", "tui", "package.json");
const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const next = {};
for (const platform of platforms) next[`@wemind/tui-${platform}`] = pkg.version;
const before = JSON.stringify(pkg.optionalDependencies ?? {}, null, 2);
const after = JSON.stringify(next, null, 2);
if (process.argv.includes("--check")) {
  if (before !== after) {
    console.error(
      "packages/tui/package.json 的 optionalDependencies 与版本不一致，运行 node scripts/sync-tui-deps.mjs",
    );
    process.exit(1);
  }
  process.exit(0);
}
pkg.optionalDependencies = next;
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
if (before !== after) console.log(`已同步 @wemind/tui -> ${pkg.version}`);
