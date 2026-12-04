// scripts/doc-impact.rules.mjs
//
// 这是什么：一张「改了代码的哪些地方 → 必须同步哪些文档」的对照表。它不是可执行脚本，由 scripts/doc-impact.mjs 读取。
//
// 覆盖范围：新增/变化的用户可见行为（环境变量、CLI 命令、内置定义、数据文件、会话/任务/大脑、目录结构、构建配置、发版）都要同步对应的普通文档。AGENTS.md 只是入口，规则不指向它：入口文档不该跟着实现细节膨胀。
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

/** 状态行（`M path` / `A path` / `R newPath`）里的路径；新增行返回空串，重命名按新路径算。 */
export function statusPath(line) {
  if (!line || line.startsWith("+")) return "";
  // 原生 name-status 行是 `R100\t<旧>\t<新>`，最后一列就是新路径。
  const cells = line.split("\t");
  if (cells.length > 1 && /^[A-Z]+$/.test(cells[0].trim())) return cells[cells.length - 1].trim();
  const m = line.match(/^[A-Z]+\s+(.+)$/);
  return m ? m[1].trim() : "";
}

/** 改/增/删（含重命名后的新路径）里，路径命中 pattern 的行。 */
function changedPath(line, pattern) {
  return /^[AMDR] /.test(line) && pattern.test(statusPath(line));
}

/** 新增行（`+<路径>\t<内容>`）落在 pathPattern 命中的文件里时返回内容，否则返回 null。 */
function addedLineContent(line, pathPattern) {
  if (!line.startsWith("+")) return null;
  const tab = line.indexOf("\t");
  if (tab < 0) return null;
  return pathPattern.test(line.slice(1, tab)) ? line.slice(tab + 1) : null;
}

export const RULES = [
  {
    id: "env-var",
    why: "新增环境变量最容易只写代码不写文档；两张环境变量表是同一份生成结果，漏改一处读者就查不到。",
    trigger: (diffLines) =>
      diffLines.some(
        (line) =>
          line.startsWith("+packages/") &&
          /\b(?:process\.env|parentEnv)\.[A-Z][A-Z0-9_]*\b/.test(line),
      ),
    anyOf: true,
    docs: [
      "docs/使用指南/速查-数据目录与环境变量.md 环境变量表",
      "docs/repowiki/09-配置项与环境变量.md 环境变量表",
    ],
  },
  {
    id: "preset",
    why: "内置 agent 定义是用户接入与切换 agent 的依据；只加 JSON 不写说明，用户查不到怎么装、有什么限制。",
    files: ["packages/wechat-daemon/src/agents/definitions/"],
    trigger: (diffLines) =>
      diffLines.some(
        (line) =>
          line.startsWith("A ") &&
          /^packages\/wechat-daemon\/src\/agents\/definitions\/[\w.-]+\.json$/.test(
            statusPath(line),
          ),
      ),
    docs: [
      "docs/接入方案/接入其它-ACP-Agent.md",
      "docs/ai/已知坑.md",
      "docs/README.md",
      "llms.txt",
    ],
  },
  {
    id: "agent-definition-fields",
    why: "定义字段的语义（默认值、适配器行为）只有接入文档讲得清；字段改了，旧说明会误导自建 agent 的人。",
    files: ["packages/wechat-daemon/src/agents/"],
    trigger: (diffLines) =>
      diffLines.some(
        (line) => line.startsWith("M ") && statusPath(line).endsWith("/agents/agent-definition.ts"),
      ),
    docs: ["docs/接入方案/接入其它-ACP-Agent.md"],
  },
  {
    id: "cli-command",
    why: "命令是用户直接调用的接口；新增或改名后，命令表必须跟上。",
    trigger: (diffLines) =>
      diffLines.some((line) => {
        if (!/^\+packages\/wechat-daemon\/src\/(?:[\w-]+\/)*manage\.ts\t/.test(line)) return false;
        return /case\s+["'][\w-]+["']/.test(line);
      }),
    docs: ["docs/使用指南/命令参考.md 命令参考"],
  },
  {
    id: "data-file",
    why: "数据落盘位置与账号目录是用户的迁移、备份依据；换了 store、账号路径或内置定义，两张表必须一起核对。",
    files: ["packages/"],
    trigger: (diffLines) =>
      diffLines.some((line) =>
        changedPath(
          line,
          /(^|\/)store\/|\/[\w-]+-store\.ts$|\/agents\/agent-paths\.ts$|\/agents\/agent-install\.ts$|\/agents\/definitions\/[\w.-]+\.json$/,
        ),
      ),
    docs: ["docs/repowiki/08-数据存储与多账号.md", "docs/使用指南/速查-数据目录与环境变量.md"],
  },
  {
    id: "behavior-session",
    why: "会话指针与恢复失败时的行为是排障重点；改了会话管理就要同步 daemon 章节与已知坑。",
    files: ["packages/wechat-daemon/src/"],
    trigger: (diffLines) =>
      diffLines.some((line) =>
        changedPath(line, /(session-manager|session-registry|session-map|handoff)\.ts$/),
      ),
    docs: ["docs/repowiki/05-daemon.md", "docs/ai/已知坑.md"],
  },
  {
    id: "behavior-worker",
    why: "任务派发、worker 进程池与回收直接影响长任务能否跑完；行为变了要同步远程任务章节与已知坑。",
    files: ["packages/wechat-daemon/src/"],
    trigger: (diffLines) =>
      diffLines.some((line) => changedPath(line, /(worker-pool|worker-acp|task-manager)\.ts$/)),
    docs: ["docs/repowiki/07-远程任务-Worker.md", "docs/ai/已知坑.md"],
  },
  {
    id: "behavior-brain",
    why: "大脑连接、反向请求与切模型是用户最容易感知的行为；改了 ACP 链路要同步大脑章节与已知坑。",
    files: ["packages/wechat-daemon/src/"],
    trigger: (diffLines) =>
      diffLines.some((line) =>
        changedPath(line, /(acp-brain|acp-connection|acp-reverse|acp-switch|acp-quiet)\.ts$/),
      ),
    docs: ["docs/repowiki/06-ACP-大脑与副本.md", "docs/ai/已知坑.md"],
  },
  {
    id: "brain-split",
    why: "大脑与 worker 的副本拆分方式（direct/managed、brain-home/worker-home）写在 ACP 章节；换了实现要一起改。",
    files: ["packages/wechat-daemon/src/"],
    trigger: (diffLines) =>
      diffLines.some((line) =>
        changedPath(line, /(agent-slot|brain-config|brain-state|brain-check)\.ts$/),
      ),
    docs: ["docs/repowiki/06-ACP-大脑与副本.md"],
  },
  {
    id: "script",
    why: "构建、发布与文档守卫脚本是开发者的日常工具；改了脚本，开发指南、部署排障或 daemon 常驻原理至少有一处要说明新行为。",
    files: ["scripts/"],
    trigger: (diffLines) =>
      diffLines.some((line) => changedPath(line, /^scripts\/[\w.-]+\.(?:mjs|ps1)$/)),
    anyOf: true,
    docs: [
      "docs/repowiki/11-开发指南.md",
      "docs/repowiki/10-部署与运维.md",
      "docs/部署与运维/daemon-常驻原理.md",
    ],
  },
  {
    id: "new-doc",
    why: "新文档不进总索引等于不存在；断链检查查不出「没被索引」。重命名按新路径同样要求。",
    trigger: (diffLines) =>
      diffLines.some((line) => {
        if (!/^[AR] /.test(line)) return false;
        return /^docs\/.*\.md$/.test(statusPath(line));
      }),
    docs: ["docs/README.md", "llms.txt"],
  },
  {
    id: "release",
    why: "版本号一变，用户要能看到改了什么、怎么升级；CHANGELOG 与发版手册不能只留在上一个版本。",
    trigger: (diffLines) =>
      diffLines.some((line) => {
        const content = addedLineContent(line, /(?:^|\/)package\.json$/);
        if (content === null || !/^\s*"version"\s*:\s*"/.test(content)) return false;
        // 新增包第一次写 version 不是一次发布；只认已有 package.json 的版本修改。
        const tab = line.indexOf("	");
        const packagePath = line.slice(1, tab);
        return !diffLines.some((other) => {
          if (!other.startsWith("A ") && !other.startsWith("A	")) return false;
          return statusPath(other) === packagePath;
        });
      }),
    docs: ["docs/发布与变更记录/CHANGELOG.md", "docs/发布与变更记录/如何发布新版本.md"],
  },
  {
    id: "restructure",
    why: "目录结构与文件职责变了，代码地图和架构章节里的「文件在哪」会立刻过期；一次大挪动尤其明显。",
    trigger: (diffLines) => {
      const adCount = diffLines.filter(
        (line) => /^[AD] /.test(line) && statusPath(line).startsWith("packages/wechat-daemon/src/"),
      ).length;
      // 只认代码路径的重命名；把 `docs/` 下的文档挪个名字，不会让代码地图过期。
      const codeRename = diffLines
        .filter((line) => line.startsWith("R "))
        .some((line) => {
          const cells = line
            .split("\t")
            .slice(1)
            .map((cell) => cell.trim())
            .filter(Boolean);
          // 带旧路径的形式（`R100\t旧\t新` 或 `R 旧 -> 新`）看两边；只给新路径时看 statusPath。
          const paths = cells.length > 1 ? cells : [statusPath(line)];
          return paths.some((p) => /^(packages|scripts)\//.test(p));
        });
      return codeRename || adCount > 5;
    },
    anyOf: true,
    docs: ["docs/ai/代码地图.md", "docs/repowiki/02-系统架构.md", "docs/repowiki/05-daemon.md"],
  },
  {
    id: "build-config",
    why: "入口、产物与发布字段变了，构建说明、发布手册和 README 的安装方式都可能失真；三处至少改一处。",
    trigger: (diffLines) =>
      diffLines.some((line) => {
        const content = addedLineContent(
          line,
          /(?:^|\/)(?:package\.json|tsconfig[\w.-]*\.json|tsdown\.config\.ts)$/,
        );
        if (content === null) return false;
        return /(?:^|[\s,{])"?(?:main|types|exports|build|files|noEmit|alwaysBundle|failOnWarn)"?\s*:/.test(
          content,
        );
      }),
    anyOf: true,
    docs: ["docs/repowiki/11-开发指南.md", "README.md", "docs/发布与变更记录/如何发布新版本.md"],
  },
  {
    id: "new-module",
    why: "新增源码文件如果代码地图里没有名字，后来的人只能靠 grep 找入口；文件名是机器能核对的最小事实。",
    files: ["packages/wechat-daemon/src/"],
    trigger: (diffLines) =>
      diffLines.some((line) => {
        if (!line.startsWith("A ")) return false;
        const p = statusPath(line);
        return /^packages\/wechat-daemon\/src\/.+\.ts$/.test(p) && !p.endsWith(".test.ts");
      }),
    // 光要求「文档动过」不够：新文件名必须真的出现在代码地图正文里。
    requiresMention: {
      doc: "docs/ai/代码地图.md",
      addedFiles: /^packages\/wechat-daemon\/src\/.+\.ts$/,
      exclude: /\.test\.ts$/,
    },
    docs: ["docs/ai/代码地图.md"],
  },
  {
    id: "manual-feature-list",
    why: "《功能手册》要当功能总目录：命令、MCP 工具、控制 MCP 工具或内置 Agent 变了，功能清单必须同步，否则读者看到的仍是旧功能表。",
    trigger: (diffLines) =>
      diffLines.some((line) =>
        changedPath(
          line,
          /^(?:packages\/wechat-daemon\/src\/(?:ipc\/chat-command-specs|control-mcp\/server\/tools|cli\/manage)\.ts|packages\/wechat-daemon\/src\/agents\/definitions\/[^/]+\.json|packages\/wechat-mcp\/src\/(?:index|tools\/[^/]+)\.ts)$/,
        ),
      ),
    docs: ["docs/功能手册/功能清单.md 功能条目"],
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
