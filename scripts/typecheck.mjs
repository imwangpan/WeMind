#!/usr/bin/env node
/**
 * 各 TS 项目的 tsc 并行跑。
 *
 * 原来 `npm run typecheck` 是三层 `npm run -w` 串行：每层都要启动一个 npm，三个包还排队；
 * 实测 3.0s，其中约 1.7s 是 npm 进程本身。这里直接 `node <tsc 的 JS 入口>`，
 * 不依赖 .bin 里的 shell 包装（Windows 上是 .cmd），进程同时启动。
 *
 * 要查哪些项目靠**扫描**得到，不写死名单：`packages/*` 里凡是有 `tsconfig.json` 的都查，
 * 再加 `tools/`（演练台这类不进发布包的开发工具）。新增一个包或工具目录，只要带 tsconfig
 * 就自动进检查——反过来，写死名单时新增包漏改这张表，就永远不会被发现。
 * 不扫 `apps/`：website 有自己的构建链，TUI 是 Go。
 *
 * 输出按项目顺序汇总，只有失败才打印该项目的 tsc 诊断（tsc 把诊断写到 stdout）。
 *
 * 导出 `typecheckAll()` 给 `scripts/build.mjs` 复用：构建前必须保证类型是干净的，
 * 但类型检查只能有一份实现，否则两条路径迟早会漂。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tsc = path.join(root, "node_modules/typescript/bin/tsc");

function discoverProjects() {
  const packages = fs
    .readdirSync(path.join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}`)
    .filter((dir) => fs.existsSync(path.join(root, dir, "tsconfig.json")))
    .sort();
  const tools = fs.existsSync(path.join(root, "tools/tsconfig.json")) ? ["tools"] : [];
  return [...packages, ...tools];
}

/** 项目目录（相对仓库根），如 `packages/wechat-daemon`、`tools`。 */
export const PROJECTS = discoverProjects();

function typecheck(project) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsc, "-p", path.join(project, "tsconfig.json")], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("error", (err) => resolve({ project, code: 1, out: `${out}${err.message}\n` }));
    child.on("close", (code) => resolve({ project, code: code ?? 1, out }));
  });
}

/**
 * 并行检查给定的项目；失败时把每个项目的诊断打到 stderr，返回是否全部通过。
 * 调用方决定失败后怎么退出（build 需要先停掉，不继续出产物）。
 */
export async function typecheckAll(projects = PROJECTS) {
  const results = await Promise.all(projects.map(typecheck));
  let failed = false;
  for (const result of results) {
    if (result.code === 0) continue;
    failed = true;
    process.stderr.write(`\n[${result.project}] 类型检查失败\n${result.out}`);
  }
  return !failed;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  if (!(await typecheckAll())) process.exit(1);
  console.log(`typecheck ok: ${PROJECTS.join(", ")}`);
}
