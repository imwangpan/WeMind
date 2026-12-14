#!/usr/bin/env node
// 校验 UI API 契约（openapi.yaml）与它的两份生成物是否同步：
//   - packages/ui-contract/src/schema.d.ts（openapi-typescript，Node 生成）
//   - packages/ui-contract/gen/models.gen.go（oapi-codegen，需要 Go）
//
// 没有 Go 时不再静默跳过：只要改动涉及契约相关文件（或完整 verify / CI），就明确报红；
// 只有「本机没装 Go 且这次改动没碰契约」才放行并提示装了 Go 再跑全量。
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 契约及其生成物：这几处任一有改动，就必须能跑 Go 校验，不能跳过。 */
const CONTRACT_PATHS = [
  "packages/ui-contract/openapi.yaml",
  "packages/ui-contract/gen/",
  "packages/ui-contract/src/schema.d.ts",
  "packages/ui-contract/scripts/",
  "scripts/check-ui-contract.mjs",
];

function git(args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf-8" });
}

/** 本次改动（工作区 + 暂存 + 相对 origin/main 的提交）是否碰到契约相关文件。 */
function touchesContract() {
  const touched = new Set();
  // 工作区：porcelain 输出是 "XY path" 或 "XY old -> new"
  const st = git(["status", "--porcelain"]);
  if (st.status === 0) {
    for (const line of (st.stdout ?? "").split("\n")) {
      const p = line
        .slice(3)
        .trim()
        .replace(/^.* -> /, "")
        .replace(/^"(.*)"$/, "$1");
      if (p) touched.add(p);
    }
  }
  // 已提交：相对 origin/main 的差异；浅克隆拿不到 merge-base 时退回最近一次提交
  const committed = [
    ["diff", "--name-only", "origin/main...HEAD"],
    ["show", "--name-only", "--pretty=format:", "HEAD"],
  ];
  for (const args of committed) {
    const r = git(args);
    if (r.status !== 0) continue;
    for (const line of (r.stdout ?? "").split("\n")) {
      const p = line.trim();
      if (p) touched.add(p);
    }
    break;
  }
  return [...touched].some((p) => CONTRACT_PATHS.some((c) => p === c || p.startsWith(c)));
}

const go = spawnSync("go", ["version"], { stdio: "ignore" });
const hasGo = go.status === 0;
const forced = process.env.WEMIND_UI_CONTRACT_STRICT === "1" || process.argv.includes("--strict");
const inCI = Boolean(process.env.CI);

if (!hasGo) {
  const needed = forced || inCI || touchesContract();
  if (!needed) {
    console.log(
      "[ui-contract] 未安装 Go，且本次改动没有碰契约相关文件，跳过生成物校验。\n" +
        "  装了 Go（https://go.dev/dl/，建议 1.23+）后会做完整校验：npm run check:ui-contract",
    );
    process.exit(0);
  }
  console.error(
    "[ui-contract] 检测到契约相关改动（或严格模式/CI），但没有找到 Go，无法校验 gen/models.gen.go 是否与 openapi.yaml 同步。\n" +
      "  安装 Go 1.23+（https://go.dev/dl/）并确保 `go version` 可用后重跑；\n" +
      "  或明确接受不经校验：WEMIND_UI_CONTRACT_SKIP=1 npm run check:ui-contract（仅限确定没动契约的场景）。",
  );
  if (process.env.WEMIND_UI_CONTRACT_SKIP === "1") {
    console.warn("[ui-contract] WEMIND_UI_CONTRACT_SKIP=1，已跳过。");
    process.exit(0);
  }
  process.exit(1);
}

const result = spawnSync(process.execPath, ["packages/ui-contract/scripts/check-generated.mjs"], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
