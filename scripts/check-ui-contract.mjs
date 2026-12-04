#!/usr/bin/env node
// CI 有 Go 时校验契约生成物；没有 Go 时至少不阻塞普通 Node 开发。
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const go = spawnSync("go", ["version"], { stdio: "ignore" });
if (go.status !== 0) {
  console.log("[ui-contract] 未安装 Go，跳过生成物校验");
  process.exit(0);
}
const result = spawnSync(process.execPath, ["packages/ui-contract/scripts/check-generated.mjs"], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
