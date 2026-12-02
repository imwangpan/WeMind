#!/usr/bin/env node
/**
 * 《功能手册》轻量守卫：只查“能枚举出来的结构”，不判断行为写得对不对。
 *
 * 查四件事：
 * 1. README 的功能地图链接到的章节文件都存在；
 * 2. 每个章节文件都有 `> 最后核对：YYYY-MM-DD`；
 * 3. 功能清单里有对应章节的标题和至少一条 `N.x` 条目（第 15 章是问答，不要求）；
 * 4. 手册目录里的章节文件都出现在 README 地图里，避免写了没人找得到。
 *
 * 用法：node scripts/check-manual.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANUAL = path.join(ROOT, "docs", "功能手册");
const README = path.join(MANUAL, "README.md");
const CHECKLIST = path.join(MANUAL, "功能清单.md");
const DATE_LINE = /^> 最后核对：\d{4}-\d{2}-\d{2}$/m;

const problems = [];

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    problems.push(`缺少文件：${path.relative(ROOT, file)}`);
    return "";
  }
}

const readme = read(README);
const checklist = read(CHECKLIST);

// 1 + 4：README 地图里的链接都存在；目录里的章节都被地图收录
const linked = new Set();
for (const m of readme.matchAll(/\]\(([^)]+\.md)\)/g)) {
  const target = m[1];
  if (target.startsWith("http")) continue;
  linked.add(path.normalize(target));
  if (!fs.existsSync(path.join(MANUAL, target))) {
    problems.push(`README 链接的文件不存在：${target}`);
  }
}

const chapters = fs
  .readdirSync(MANUAL)
  .filter((name) => /^\d{2}-.+\.md$/.test(name))
  .sort();

for (const name of chapters) {
  const file = path.join(MANUAL, name);
  const body = read(file);
  if (!DATE_LINE.test(body)) {
    problems.push(`缺少或格式不对的“最后核对”：docs/功能手册/${name}`);
  }
  if (!linked.has(name)) {
    problems.push(`章节没有出现在 README 功能地图里：${name}`);
  }
  const num = name.slice(0, 2);
  if (num === "15") continue; // 排障问答，不占功能编号
  if (!new RegExp(`^## ${num} `, "m").test(checklist)) {
    problems.push(`功能清单里没有第 ${num} 章的标题`);
  }
  const row = new RegExp(`^\\| ${Number(num)}\\.\\d+ `, "m");
  if (!row.test(checklist)) {
    problems.push(`功能清单里没有第 ${num} 章的条目`);
  }
}

if (problems.length) {
  console.error("功能手册检查未通过：");
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}

console.log(`功能手册检查通过：${chapters.length} 章，README 地图与功能清单一致。`);
