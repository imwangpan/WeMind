// scripts/doc-impact.rules.mjs
//
// 这是什么：一张「改了代码的哪些地方 → 必须同步哪些文档」的对照表。它不是可执行脚本，由 scripts/doc-impact.mjs 读取。
//
// 只登记三类「漏了读者就查不到」的改动：新增环境变量、新增 CLI 命令、新增文档。前两类的文档表由 scripts/gen-docs-tables.mjs 自动生成，重新生成表格（npm run docs:tables）就满足规则。
//
// 每条规则字段：
//   id     规则名（出现在输出里）
//   why    一句话：这条规则防的是什么
//   files  可选，限定只看这些路径的 diff；不写则看全部
//   trigger(diffLines) 判断是否触发；diffLines 是 git diff --name-status -M 后的「状态 + 路径」行（如 "M packages/x.ts"）与新增行（`+<路径>\t<内容>`）的混合数组
//   docs   触发后必须同步的文档（路径 + 可选的章节说明）
//   anyOf  可选；为 true 时 docs 里改任意一篇即可，默认每篇都要改
//
// 豁免：提交信息或 PR 描述里写一行 `Docs-Impact: none — <理由>`。
// pre-commit 阶段还没有提交信息，改用环境变量 DOCS_IMPACT（值只写 `none — Pure refactor` 即可）。
// 分支级检查（merge-base..HEAD）包含多个提交时，最近一次提交信息不作数；要豁免整条分支必须显式设置 DOCS_IMPACT_MESSAGE，避免 HEAD 的一句「只改注释」跳过前面提交的缺口。
// 允许的理由只有 Pure refactor / Comment only / Test update 三种，见文件末尾。

export const RULES = [
  {
    id: "env-var",
    why: "新增环境变量最容易只写代码不写文档；跑 npm run docs:tables 重新生成环境变量表即可（两篇文档里的表是同一份生成结果）。",
    trigger: (diffLines) =>
      diffLines.some(
        (line) => line.startsWith("+packages/") && /\bprocess\.env\.[A-Z][A-Z0-9_]*\b/.test(line),
      ),
    anyOf: true,
    docs: [
      "docs/使用指南/速查-数据目录与环境变量.md 环境变量表",
      "docs/repowiki/09-配置项与环境变量.md 环境变量表",
    ],
  },
  {
    id: "cli-command",
    why: "命令是用户直接调用的接口；新增或改名后跑 npm run docs:tables 重新生成 README 的命令表。",
    trigger: (diffLines) =>
      diffLines.some(
        (line) =>
          /^\+packages\/wechat-daemon\/src\/(?:[\w-]+\/)*manage\.ts\t/.test(line) &&
          /case\s+["'][\w-]+["']/.test(line),
      ),
    docs: ["README.md 命令一览"],
  },
  {
    id: "new-doc",
    why: "新文档不进总索引等于不存在；断链检查查不出「没被索引」。",
    trigger: (diffLines) =>
      diffLines.some(
        (line) => line.startsWith("A ") && /^docs\/.*\.md$/.test(line.slice(2).trim()),
      ),
    docs: ["docs/README.md", "llms.txt"],
  },
];

/**
 * 豁免理由白名单。
 *
 * 为什么允许豁免：没有豁免的检查一定会被 `git commit --no-verify` 绕过，机制等于零。
 * 为什么只有这三种：它们都表示「行为语义没变」，文档确实不需要跟。
 * 其它任何理由（如「时间不够」）都不放行。
 */
export const VALID_ESCAPE_HATCH_REASONS = /^(Pure refactor|Comment only|Test update)$/i;
