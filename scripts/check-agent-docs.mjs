#!/usr/bin/env node
/**
 * 接入文档检查：存在性 + 定义字段名。
 *
 * 对 packages/wechat-daemon/src/agents/definitions/*.json 里的每个内置定义：
 * 1. docs/接入方案/ 下要有一篇对应的接入文档（先按文件名匹配，大小写与连字符不敏感；对不上再看是否只有一篇正文提到该 agent 名）。
 * 2. 定义里出现的字段名（bin / args / mcpFormat / restore）要在该文档正文里出现——字段改名后文档会静默过期。
 * 不查自然语言，也不要求写满哪些小节。
 *
 * 用法：node scripts/check-agent-docs.mjs
 * 退出码：0 = 每个内置 agent 都有文档且字段名都提到；1 = 有缺失（逐个打印）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readBuiltinDefinitions } from "./agent-definitions.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC_DIR = "docs/接入方案";

/** 名称归一化：大小写与连字符不参与比较（claude-code ↔ 接入-ClaudeCode.md）。 */
export function normName(text) {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * 找预设对应的接入文档。
 *
 * 先按文件名匹配（`接入-ClaudeCode.md` ↔ `claude-code`），这是唯一可靠的对应关系。
 * 文件名对不上时才退回「正文出现预设名」，且只接受唯一命中——否则通用文档会把多个预设都抢走。
 */
export function findDocForPreset(name, docs) {
  const target = normName(name);
  const byFile = docs.find((doc) => {
    const base = doc.file
      .replace(/^.*[\\/]/, "")
      .replace(/^接入-/, "")
      .replace(/\.md$/, "");
    return normName(base) === target;
  });
  if (byFile) return byFile;
  const hits = docs.filter((doc) =>
    new RegExp(`(^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`).test(
      doc.text,
    ),
  );
  return hits.length === 1 ? hits[0] : null;
}

/** 要检查是否在接入文档里出现的定义字段名。 */
export const CHECKED_FIELDS = ["bin", "args", "mcpFormat", "restore"];

/**
 * 定义里实际存在、但文档正文没提到的字段名。
 *
 * 字段名前后不能紧邻字母/数字/下划线，避免 `binary` 命中 `bin`。
 */
export function missingFieldMentions(definition, text) {
  const present = CHECKED_FIELDS.filter((field) => Object.hasOwn(definition, field));
  return present.filter(
    (field) => !new RegExp(`(^|[^A-Za-z0-9_])${field}([^A-Za-z0-9_]|$)`).test(text),
  );
}

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function main() {
  const definitions = readBuiltinDefinitions(ROOT).map((def) => ({
    name: def.name,
    definition: def,
  }));
  const names = definitions.map((entry) => entry.name);
  if (names.length === 0) {
    console.error("内置定义目录里没有任何 JSON，脚本或目录结构需要更新。");
    return 1;
  }

  const files = fs
    .readdirSync(path.join(ROOT, DOC_DIR))
    .filter((f) => /^接入-.+\.md$/.test(f) && f !== "接入其它-ACP-Agent.md")
    .sort();
  const docs = files.map((f) => ({ file: `${DOC_DIR}/${f}`, text: readText(`${DOC_DIR}/${f}`) }));

  const missing = definitions.filter((entry) => !findDocForPreset(entry.name, docs));
  for (const { name } of missing) {
    console.error(
      `[${name}] 缺少接入文档：${DOC_DIR}/ 下没有对应的「接入-${name}.md」，也没有唯一一篇正文提到 ${name}`,
    );
  }

  const fieldMisses = [];
  for (const entry of definitions) {
    const doc = findDocForPreset(entry.name, docs);
    if (!doc) continue;
    const fields = missingFieldMentions(entry.definition, doc.text);
    if (fields.length > 0) fieldMisses.push({ name: entry.name, doc: doc.file, fields });
  }
  for (const { name, doc, fields } of fieldMisses) {
    console.error(`[${name}] ${doc} 正文没提到定义字段：${fields.join("、")}`);
  }

  if (missing.length === 0 && fieldMisses.length === 0) {
    console.log(
      `check-agent-docs 通过：${names.length} 个内置 agent 都有接入文档，定义字段名都在。`,
    );
    return 0;
  }
  console.error(
    `\ncheck-agent-docs 未通过：${missing.length}/${names.length} 个内置 agent 缺少接入文档，${fieldMisses.length} 篇缺少字段名。`,
  );
  return 1;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main();
