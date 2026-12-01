#!/usr/bin/env node
/**
 * 改动影响检查：改了代码，必须同步改文档。
 *
 * 两种用法：
 *   npm run doc-impact           打印本次改动触发了哪些规则、每条规则要求同步哪些文档（只读、不失败）
 *   npm run check:impact  断言这些文档确实也在本次 diff 里；缺一个就 exit 1
 *
 * 规则在 scripts/doc-impact.rules.mjs：绝大多数只判断「该改的文档有没有出现在 diff 里」；new-module 额外读代码地图正文，确认新增文件名真的被收录。
 *
 * 对比范围：
 *   默认        当前分支相对 main 的 merge-base（含工作区未提交改动与未跟踪文件）
 *   --staged    暂存区（pre-commit 用）
 *   --base REF  指定对比基准
 *
 * 豁免：
 *   --check 时认三种来源，任一含 `Docs-Impact: none — <理由>` 即放行。
 *   - pre-commit 阶段提交信息还不存在，读环境变量 DOCS_IMPACT（如 `DOCS_IMPACT=none — Pure refactor`）
 *   - CI / 本地已提交场景读环境变量 DOCS_IMPACT_MESSAGE（显式声明，覆盖整条对比范围）
 *   - 最近一次提交信息**只在对比范围恰好包含一个提交时**生效；多提交分支不能用 HEAD 的「Comment only」把整条分支的文档检查一起跳过
 *   允许的理由只有 Pure refactor / Comment only / Test update，见规则表末尾。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { RULES, statusPath, VALID_ESCAPE_HATCH_REASONS } from "./doc-impact.rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** git 的输出可能超过 Node 默认 1MB maxBuffer（大分支/大文档 diff），显式放宽。 */
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(args) {
  // core.quotepath=false：否则中文路径会被写成 `"docs/...\345\244..."`，规则里的文档路径永远对不上。
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: GIT_MAX_BUFFER,
  });
}

function tryGit(args) {
  try {
    return git(args);
  } catch {
    return null;
  }
}

/** 还原 git 的 C 风格引号路径（`"docs/\346\226\207..."`）；未加引号的原样返回。 */
export function unquoteGitPath(raw) {
  const text = raw ?? "";
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2) return text;
  const inner = text.slice(1, -1);
  const bytes = [];
  const simple = { n: 10, t: 9, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[i + 1] ?? "";
    if (/^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** 解析 `git diff --name-status -M`：每行是 `<状态>\t<路径>`，重命名是 `R100\t<旧>\t<新>`。 */
export function parseNameStatus(output) {
  const files = [];
  for (const raw of output.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    const parts = raw.split("\t");
    const status = (parts[0] ?? "").trim();
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      files.push({
        status: status[0],
        oldPath: unquoteGitPath(parts[1]),
        path: unquoteGitPath(parts[2]),
      });
    } else {
      files.push({ status: status[0], path: unquoteGitPath(parts[1]) });
    }
  }
  return files;
}

/**
 * 解析 `git diff -U0` 的新增行，格式为 `+<路径>\t<内容>`。
 *
 * 带上路径是必须的：否则 `scripts/*.mjs` 里读 `process.env` 也会触发「新增环境变量」规则，规则无法区分「包源码里的对外变量」与「脚本自己的内部开关」。
 */
export function parseAddedLines(output) {
  const lines = [];
  let current = null;
  for (const raw of output.split(/\r?\n/)) {
    if (raw.startsWith("+++ ")) {
      const p = unquoteGitPath(raw.slice(4));
      current = p === "/dev/null" ? null : p.replace(/^b\//, "");
      continue;
    }
    if (raw.startsWith("+") && current) lines.push(`+${current}\t${raw.slice(1)}`);
  }
  return lines;
}

/** 还原 git ls-files 输出：C 风格引号路径先还原，空行与目录项丢掉。 */
export function parseLsFiles(raw) {
  return (raw ?? "")
    .split(/\r?\n/)
    .map((line) => unquoteGitPath(line))
    .filter((p) => p && !p.endsWith("/"));
}

/** 把文件状态行与新增内容行合成规则可读的数组：`"M path"`、`"+内容"`。 */
export function toRuleInput(files, addedLines) {
  const statusLines = files.map((f) => {
    const p = f.path ?? "";
    return `${f.status} ${p}`;
  });
  return [...statusLines, ...addedLines];
}

/** 从规则表的 docs 条目里取路径：`docs/x.md §6、§7` → `docs/x.md`。 */
export function docPathOf(entry) {
  const m = entry.match(/^[^\s]+?\.(?:md|txt)/);
  return m ? m[0] : entry.split(/\s+/)[0];
}

/** 解析豁免声明。格式：`Docs-Impact: none — Pure refactor`。 */
export function parseEscapeHatch(text) {
  if (!text) return null;
  const m = text.match(/Docs-Impact:\s*(none|required)\s*[—–-]\s*([^\r\n]+)/i);
  if (!m) return null;
  const reason = m[2].trim();
  return { status: m[1].toLowerCase(), reason, valid: VALID_ESCAPE_HATCH_REASONS.test(reason) };
}

/** 环境变量版本：只写理由部分（如 `none — Pure refactor`），补上标准前缀后复用同一个解析。 */
export function parseEscapeHatchEnv(value) {
  if (!value) return null;
  return parseEscapeHatch(value) ?? parseEscapeHatch(`Docs-Impact: ${value}`);
}

function resolveBase(explicit) {
  if (explicit) return explicit;
  if (tryGit(["rev-parse", "--verify", "origin/main"])) return "origin/main";
  if (tryGit(["rev-parse", "--verify", "main"])) return "main";
  return null;
}

function mergeBase(base) {
  return tryGit(["merge-base", base, "HEAD"])?.trim() || base;
}

/** 未跟踪文件是否落在规则关心的范围里（文档、源码、脚本与根目录的三份入口文档）。 */
export function isUntrackedInScope(rel) {
  return (
    /^(?:packages|scripts|docs)\//.test(rel) || /^(?:AGENTS\.md|README\.md|llms\.txt)$/.test(rel)
  );
}

function collectDiff({ staged, base }) {
  if (staged) {
    const nameStatus = git(["diff", "--cached", "--name-status", "-M"]);
    const content = git(["diff", "--cached", "-U0"]);
    return {
      files: parseNameStatus(nameStatus),
      added: parseAddedLines(content),
      commitCount: 0,
      dirty: false,
    };
  }
  const resolved = resolveBase(base);
  if (!resolved) return null;
  const mb = mergeBase(resolved);
  const nameStatus = git(["diff", "--name-status", "-M", mb]);
  const content = git(["diff", "-U0", mb]);
  const files = parseNameStatus(nameStatus);
  const added = parseAddedLines(content);
  const commitCount = Number((tryGit(["rev-list", "--count", `${mb}..HEAD`]) ?? "").trim() || 0);
  // dirty 只看已跟踪文件的改动：TASK_NOTES.md 之类的本地未跟踪笔记不该让单提交的提交信息豁免失效。
  const dirty = Boolean((tryGit(["status", "--porcelain", "--untracked-files=no"]) ?? "").trim());

  // `git diff` 不含未跟踪文件；本地 verify 时常还没 git add，漏掉它们会让规则假绿。未跟踪文件整体当作新增：状态行 A + 每行内容都当新增行。
  const untracked = parseLsFiles(tryGit(["ls-files", "--others", "--exclude-standard"])).filter(
    (p) => !p.startsWith(".worktrees/") && !p.startsWith(".agents/"),
  );
  const untrackedInScope = untracked.some(isUntrackedInScope);
  for (const rel of untracked) {
    files.push({ status: "A", path: rel });
    try {
      const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
      added.push(...text.split(/\r?\n/).map((line) => `+${rel}\t${line}`));
    } catch {
      // 读不到就只记录路径，规则仍能看到「新增了这个文件」。
    }
  }
  return { files, added, commitCount, dirty, untrackedInScope };
}

/** 从规则输入行取路径：状态行 `M path` / 新增行 `+path\t内容`。 */
function pathOfRuleLine(line) {
  if (line.startsWith("+")) {
    const tab = line.indexOf("\t");
    return tab > 0 ? line.slice(1, tab) : line.slice(1);
  }
  const m = line.match(/^[A-Z]+\s+(.+)$/);
  return m ? m[1] : "";
}

/** 规则声明 files 时，只把落在这些目录里的行交给 trigger。 */
function inRuleScope(rule, line) {
  if (!rule.files) return true;
  const p = pathOfRuleLine(line);
  return rule.files.some((dir) => {
    const prefix = dir.endsWith("/") ? dir : `${dir}/`;
    return p === dir || p.startsWith(prefix);
  });
}

/** 触发所有规则，返回被触发的规则列表。 */
export function matchRules(rules, ruleInput) {
  return rules.filter((rule) => {
    const scopedInput = rule.files
      ? ruleInput.filter((line) => inRuleScope(rule, line))
      : ruleInput;
    return rule.trigger(scopedInput);
  });
}

/** 纯函数：规则要求的文档里还缺哪些。anyOf 规则改了任意一篇就不缺。 */
export function missingDocs(rule, changedPaths) {
  const missing = rule.docs.map(docPathOf).filter((p) => !changedPaths.has(p));
  // anyOf：docs 是多篇候选文档，改任意一篇即可（如两篇文档里是同一份自动生成的表）。默认语义是「每篇都必须改」：同一事实写在多处时，只改一处就是文档与代码不一致。
  if (rule.anyOf && missing.length < rule.docs.length) return [];
  return missing;
}

/** 规则要求正文提到新增文件的 basename（new-module）；文档读不到按全部缺失算。 */
export function missingMentions(rule, ruleInput, root = ROOT) {
  const spec = rule.requiresMention;
  if (!spec) return [];
  const names = [
    ...new Set(
      ruleInput
        .filter((line) => line.startsWith("A "))
        .map((line) => statusPath(line))
        .filter((p) => spec.addedFiles.test(p) && !(spec.exclude && spec.exclude.test(p)))
        .map((p) => path.posix.basename(p)),
    ),
  ];
  if (names.length === 0) return [];
  let text;
  try {
    text = fs.readFileSync(path.join(root, docPathOf(spec.doc)), "utf8");
  } catch {
    return names;
  }
  return names.filter((name) => !text.includes(name));
}

export function readEscapeHatch({
  staged,
  allowCommitMessage = true,
  lastCommitMessage,
  env = process.env,
} = {}) {
  const fromEnv = env.DOCS_IMPACT;
  const fromMessage = env.DOCS_IMPACT_MESSAGE;
  const fromLastCommit =
    !staged && allowCommitMessage
      ? (lastCommitMessage ?? tryGit(["log", "-1", "--format=%B"]))
      : null;
  for (const parsed of [
    parseEscapeHatchEnv(fromEnv),
    parseEscapeHatchEnv(fromMessage),
    parseEscapeHatch(fromLastCommit),
  ]) {
    if (parsed) return parsed;
  }
  return null;
}

/**
 * 只有「范围恰好一个提交、已跟踪文件干净、且没有落在文档/源码范围内的未跟踪文件」时，HEAD 的提交信息才覆盖本次检查的 diff；未跟踪的新文档/源码不是那个提交的一部分。
 */
export function commitMessageCoversDiff({ commitCount, dirty, untrackedInScope = false }) {
  return commitCount === 1 && !dirty && !untrackedInScope;
}

function printRule(rule) {
  console.log(`[${rule.id}] ${rule.why}`);
  for (const entry of rule.docs) console.log(`   ${entry}`);
  if (rule.anyOf) console.log("  （改其中任意一篇即可）");
  console.log("");
}

function main(argv) {
  const check = argv.includes("--check");
  const staged = argv.includes("--staged");
  const baseIndex = argv.indexOf("--base");
  const base = baseIndex >= 0 ? argv[baseIndex + 1] : undefined;

  const diff = collectDiff({ staged, base });
  if (!diff) {
    console.log("没有可用的对比基准（main / origin/main 都不存在），跳过 doc-impact。");
    return 0;
  }
  if (diff.files.length === 0 && diff.added.length === 0) {
    console.log("本次改动为空，跳过 doc-impact。");
    return 0;
  }

  const ruleInput = toRuleInput(diff.files, diff.added);
  const triggered = matchRules(RULES, ruleInput);
  if (triggered.length === 0) {
    console.log("没有触发任何文档同步规则。");
    return 0;
  }

  if (!check) {
    console.log(`本次改动触发 ${triggered.length} 条规则：\n`);
    for (const rule of triggered) printRule(rule);
    console.log(
      "提交前请同步上述文档，或用 `Docs-Impact: none — <理由>` 豁免（理由仅限 Pure refactor / Comment only / Test update）。",
    );
    return 0;
  }

  // 删除不算同步：只认本次新增/修改/重命名后的路径。
  const changedPaths = new Set(diff.files.filter((f) => f.status !== "D").map((f) => f.path));
  const failures = triggered
    .map((rule) => ({
      rule,
      missing: missingDocs(rule, changedPaths),
      mentions: missingMentions(rule, ruleInput),
    }))
    .filter(({ missing, mentions }) => missing.length > 0 || mentions.length > 0);

  // 最近一次提交信息只对它自己的 diff 负责。分支对比是 merge-base..HEAD，多提交时不能拿 HEAD 的一句「Comment only」豁免整条分支。
  const escape = readEscapeHatch({
    staged,
    allowCommitMessage: commitMessageCoversDiff(diff),
  });
  if (escape?.status === "none") {
    if (escape.valid) {
      console.log(`豁免生效：${escape.status} — ${escape.reason}`);
      return 0;
    }
    console.error(`豁免理由不合法：${escape.reason}`);
    console.error("允许的理由只有：Pure refactor / Comment only / Test update。");
    return 1;
  }

  if (failures.length === 0) {
    console.log(`doc-impact 通过：${triggered.length} 条规则要求的文档都已在本次改动中同步。`);
    return 0;
  }

  console.error(`doc-impact 未通过：${failures.length} 条规则缺少文档同步。\n`);
  for (const { rule, missing, mentions } of failures) {
    console.error(`[${rule.id}] ${rule.why}`);
    if (rule.anyOf) console.error(`  缺少（改其中任意一篇即可）：${missing.join("、")}`);
    else for (const p of missing) console.error(`  缺少：${p}`);
    if (mentions.length > 0) {
      console.error(
        `  ${docPathOf(rule.requiresMention.doc)} 正文缺少新增模块名：${mentions.join("、")}`,
      );
    }
    console.error("");
  }
  console.error("如确属纯重构/只改注释/只改测试，用 `Docs-Impact: none — <理由>` 豁免：");
  console.error('  pre-commit：DOCS_IMPACT="none — Pure refactor" git commit ...');
  console.error("  单提交范围：在提交信息里加一行 `Docs-Impact: none — Pure refactor`");
  console.error(
    '  多提交分支/CI：显式设置 DOCS_IMPACT_MESSAGE="none — Pure refactor"（提交信息不会跨提交生效）',
  );
  return 1;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
