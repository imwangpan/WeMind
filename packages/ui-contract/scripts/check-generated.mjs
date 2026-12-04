#!/usr/bin/env node
/**
 * 检查提交的 Go 模型是否与 openapi.yaml 同步。
 * 用临时 config 把结果生成到临时文件，再逐字节比较；有差异说明改了契约但没跑 generate。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const generated = path.join(root, "gen/models.gen.go");
const tempConfig = path.join(root, "oapi-codegen.check.yaml");
const temp = path.join(root, "gen/models.gen.go.check");
fs.writeFileSync(
  tempConfig,
  "package: contract\ngenerate:\n  models: true\noutput: gen/models.gen.go.check\n",
);

const result = spawnSync(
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
if (result.status !== 0) {
  fs.rmSync(tempConfig, { force: true });
  process.exit(result.status ?? 1);
}

const same = fs.readFileSync(generated, "utf8") === fs.readFileSync(temp, "utf8");
fs.rmSync(temp, { force: true });
fs.rmSync(tempConfig, { force: true });
if (!same) {
  console.error(
    "[ui-contract] gen/models.gen.go 与 openapi.yaml 不同步，请运行 npm run generate -w @wemind/ui-contract",
  );
  process.exit(1);
}
console.log("[ui-contract] Go 模型与 OpenAPI 同步");
