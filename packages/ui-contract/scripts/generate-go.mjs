#!/usr/bin/env node
/**
 * 从 OpenAPI 生成 Go 模型。只在手动改契约或发版前跑，不进入 npm verify：
 * verify 是 Node-only，生成 Go 需要 Go 工具链；生成结果已提交，CI 用 check 脚本比对。
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const result = spawnSync(
  "go",
  [
    "run",
    "github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.4.1",
    "-config",
    "oapi-codegen.yaml",
    "openapi.yaml",
  ],
  { cwd: root, stdio: "inherit" },
);
process.exit(result.status ?? 1);
