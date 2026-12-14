#!/usr/bin/env node
/**
 * 检查 UI 契约的生成物是否与 openapi.yaml 同步：
 *   - gen/models.gen.go：oapi-codegen 生成到临时文件，逐字节比较
 *   - src/schema.d.ts：openapi-typescript 生成到临时文件，逐字节比较（不需要 Go）
 * 有差异说明改了契约但没跑 `npm run generate -w @wemind/ui-contract`。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ok = [];
const stale = [];
const errors = [];

function cleanup(files) {
  for (const f of files) fs.rmSync(f, { force: true, recursive: true });
}

// ---- 1) TypeScript 类型（openapi-typescript，纯 Node） ----
// 生成物与仓库存档的排版会经过 `npm run format`（oxfmt），而 openapi-typescript 自己输出的缩进是 4 空格，
// 直接比字节会永久报「不同步」。比对前把两边都复制到临时目录、按仓库同一套 oxfmt 规则格式化再比
//（临时目录没有仓库存档的「已格式化」身份，不会被跳过）。
const schemaDecl = path.join(root, "src/schema.d.ts");
const schemaTemp = path.join(root, "src/schema.d.ts.check");
const fmtDir = fs.mkdtempSync(path.join(os.tmpdir(), "wemind-ui-contract-"));
const oxfmt = path.join(
  root,
  "../../node_modules/.bin",
  process.platform === "win32" ? "oxfmt.cmd" : "oxfmt",
);
const openapiTs = path.join(
  root,
  "node_modules/.bin",
  process.platform === "win32" ? "openapi-typescript.cmd" : "openapi-typescript",
);
const fmtA = path.join(fmtDir, "generated.ts");
const fmtB = path.join(fmtDir, "committed.ts");

/** Windows 上 .cmd 需要经 cmd /c 调起；直接 spawnSync(.cmd) 会 ENOENT。 */
function runCmd(bin, args, cwd, stdio = "inherit") {
  return process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", bin, ...args], { cwd, stdio })
    : spawnSync(bin, args, { cwd, stdio });
}

function normalize(file, out) {
  fs.writeFileSync(out, fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"), "utf8");
  const r = runCmd(oxfmt, [out], fmtDir, "ignore");
  return r.status === 0;
}

function sameAfterFormat(a, b) {
  const okFmt = normalize(a, fmtA) && normalize(b, fmtB);
  return okFmt
    ? fs.readFileSync(fmtA, "utf8") === fs.readFileSync(fmtB, "utf8")
    : fs.readFileSync(a, "utf8") === fs.readFileSync(b, "utf8");
}

const tsResult = runCmd(openapiTs, ["openapi.yaml", "-o", schemaTemp], root);
if (tsResult.status !== 0) {
  cleanup([schemaTemp]);
  errors.push("openapi-typescript 生成失败（未生成 src/schema.d.ts.check 可比对）");
} else {
  const same = sameAfterFormat(schemaDecl, schemaTemp);
  cleanup([schemaTemp]);
  if (same) ok.push("TypeScript 类型");
  else stale.push("packages/ui-contract/src/schema.d.ts（openapi-typescript）");
}

// ---- 2) Go 模型（oapi-codegen，需要 Go） ----
const go = spawnSync("go", ["version"], { stdio: "ignore" });
if (go.status !== 0) {
  console.warn(
    "[ui-contract] 未找到 go，跳过 gen/models.gen.go 的同步校验（装了 Go 才会全量比对）",
  );
} else {
  const generated = path.join(root, "gen/models.gen.go");
  const tempConfig = path.join(root, "oapi-codegen.check.yaml");
  const temp = path.join(root, "gen/models.gen.go.check");
  fs.writeFileSync(
    tempConfig,
    "package: contract\ngenerate:\n  models: true\noutput: gen/models.gen.go.check\n",
  );
  const goResult = spawnSync(
    "go",
    [
      "run",
      "github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.4.1",
      "-config",
      "oapi-codegen.check.yaml",
      "openapi.yaml",
    ],
    { cwd: root, stdio: "inherit" },
  );
  if (goResult.status !== 0) {
    cleanup([temp, tempConfig]);
    errors.push("oapi-codegen 生成失败");
  } else {
    const same = fs.readFileSync(generated, "utf8") === fs.readFileSync(temp, "utf8");
    cleanup([temp, tempConfig]);
    if (same) ok.push("Go 模型");
    else stale.push("packages/ui-contract/gen/models.gen.go（oapi-codegen）");
  }
}

cleanup([fmtDir]);
for (const e of errors) console.error(`[ui-contract] ${e}`);
for (const s of stale) console.error(`[ui-contract] ${s} 与 openapi.yaml 不同步`);
if (errors.length || stale.length) {
  console.error(
    "[ui-contract] 请运行 `npm run generate -w @wemind/ui-contract` 重新生成后提交（补 Go：https://go.dev/dl/）",
  );
  process.exit(1);
}
console.log(`[ui-contract] 生成物与 OpenAPI 同步：${ok.join("、")}`);
