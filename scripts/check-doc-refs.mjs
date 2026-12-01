#!/usr/bin/env node
/**
 * 反引号路径检查：现行文档里写的仓库路径必须真实存在。
 *
 * 为什么存在：`check-docs.mjs` 只查 Markdown 链接，`[文字](路径)` 之外的 `` `packages/.../x.ts` `` 没人管；文件搬家后这类引用会静默过期。
 *
 * 扫哪里：`docs/**\/*.md`、根 `README.md`、`packages/*\/README.md`。
 * 不扫：CHANGELOG（已发布段是历史）、`docs/审查与质量记录/`（当时的记录）、
 * 头部声明自己是历史记录的设计文档，以及 `<!-- doc-refs: ignore-start -->` 到 `<!-- doc-refs: ignore-end -->` 之间的段落。
 * 设计文档里以 `docs/` 开头的路径可能指 `apps/website/docs/`，不做仓库根解析。
 *
 * 只报错、不改文档。别名表用于已搬家但仍被旧路径引用的文件。
 *
 * 用法：node scripts/check-doc-refs.mjs
 * 退出码：0 = 没有过期路径（或没有可检查的路径）；1 = 有路径不存在。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 已搬家的旧路径 → 现行候选。命中任一候选即视为存在。 */
export const PATH_ALIASES = {
  "packages/wechat-daemon/src/index.ts": [
    "packages/wechat-daemon/src/daemon/boot/index.ts",
    "packages/wechat-daemon/src/daemon/turn/turn.ts",
  ],
};

/** 反引号路径必须带扩展名，或以 / 结尾（目录）。 */
const PATH_EXT = /\.(?:md|ts|mjs|js|json|ps1|txt|yml|yaml|toml|html|vue|css|sh|bat|cmd|lock)$/;
/** 只认仓库内路径：带已知顶层目录，或是根目录文件。相对文件名（`foo.ts`）不检查，避免把示例当成真路径。 */
const REPO_PREFIX = /^(?:packages|docs|scripts|apps|\.github|\.githooks)\//;
const ROOT_FILE =
  /^(?:README\.md|AGENTS\.md|llms\.txt|package\.json|package-lock\.json|vitest\.config\.ts)$/;
const EXCLUDED = [/^docs\/发布与变更记录\/CHANGELOG\.md$/, /^docs\/审查与质量记录\//];

/** 是否是值得解析的路径写法。模板占位（`<x>`、`*`、`...`）直接跳过。 */
export function isDocRefCandidate(span) {
  if (!PATH_EXT.test(span) && !span.endsWith("/")) return false;
  if (/[*<>{}]|\.\.\.|…/.test(span)) return false;
  return REPO_PREFIX.test(span) || ROOT_FILE.test(span);
}

/** 路径存在（含别名候选）。 */
export function docRefExists(rel, root = ROOT) {
  if (fs.existsSync(path.join(root, rel))) return true;
  const aliases = PATH_ALIASES[rel] ?? [];
  return aliases.some((alias) => fs.existsSync(path.join(root, alias)));
}

/** 设计文档头部声明自己是历史记录时整篇跳过。 */
export function isHistoricalDoc(text) {
  const head = text.split(/\r?\n/).slice(0, 15).join("\n");
  return /历史实施记录|历史记录/.test(head);
}

/** 收集要扫描的现行文档。 */
export function collectDocFiles(root = ROOT) {
  const files = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".md")) files.push(child);
    }
  };
  walk("docs");
  if (fs.existsSync(path.join(root, "README.md"))) files.push("README.md");
  const packagesDir = path.join(root, "packages");
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `packages/${entry.name}/README.md`;
      if (fs.existsSync(path.join(root, rel))) files.push(rel);
    }
  }
  return files.sort();
}

/**
 * 扫描并返回缺失引用。
 *
 * @returns {{ hits: {file: string, line: number, span: string}[], files: number, refs: number }}
 */
export function scanDocRefs({ root = ROOT } = {}) {
  const hits = [];
  let refs = 0;
  const files = collectDocFiles(root).filter((file) => !EXCLUDED.some((re) => re.test(file)));

  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    const designDoc = file.startsWith("docs/设计文档/");
    if (designDoc && isHistoricalDoc(text)) continue;

    let fence = false;
    let ignore = false;
    text.split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        fence = !fence;
        return;
      }
      if (/doc-refs:\s*ignore-start/.test(line)) ignore = true;
      if (/doc-refs:\s*ignore-end/.test(line)) ignore = false;
      if (fence || ignore) return;

      for (const m of line.matchAll(/`([^`\n]+)`/g)) {
        const span = m[1].trim();
        if (!isDocRefCandidate(span)) continue;
        // 设计文档描述官网时，`docs/...` 是 apps/website 内的相对路径。
        if (designDoc && span.startsWith("docs/")) continue;
        refs += 1;
        if (!docRefExists(span, root)) hits.push({ file, line: index + 1, span });
      }
    });
  }
  return { hits, files: files.length, refs };
}

function main() {
  const { hits, files, refs } = scanDocRefs();
  if (hits.length === 0) {
    console.log(
      `check-doc-refs 通过：${files} 篇文档、${refs} 个路径都存在（或没有可检查的路径）。`,
    );
    return 0;
  }
  for (const { file, line, span } of hits) {
    console.error(`${file}:${line}  ${span}`);
  }
  console.error(`\ncheck-doc-refs 未通过：${hits.length} 个反引号路径不存在。`);
  console.error(
    "请改文档里的路径，或给已搬家的文件在 scripts/check-doc-refs.mjs 的 PATH_ALIASES 补别名。",
  );
  return 1;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main();
