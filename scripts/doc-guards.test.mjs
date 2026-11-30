import { describe, expect, it } from "vitest";

import {
  GIT_MAX_BUFFER,
  commitMessageCoversDiff,
  docPathOf,
  isUntrackedInScope,
  matchRules,
  missingDocs,
  parseAddedLines,
  parseLsFiles,
  parseEscapeHatch,
  parseEscapeHatchEnv,
  parseNameStatus,
  readEscapeHatch,
  toRuleInput,
  unquoteGitPath,
} from "./doc-impact.mjs";
import { RULES } from "./doc-impact.rules.mjs";
import { parseDefinition } from "./agent-definitions.mjs";
import { findDocForPreset, normName } from "./check-agent-docs.mjs";
import {
  collectCliCommands,
  collectWechatCommands,
  extractBlock,
  extractDefault,
  normalizeTableBlock,
  parsePresetRows,
  renderEnvVarsTable,
  replaceBlock,
} from "./gen-docs-tables.mjs";

describe("doc-impact 解析", () => {
  it("git diff 缓冲大于 Node 默认 1MB（大分支不再 ENOBUFS）", () => {
    expect(GIT_MAX_BUFFER).toBeGreaterThan(1024 * 1024);
  });

  it("解析 name-status：普通状态与重命名", () => {
    const files = parseNameStatus(
      ["M\tpackages/a.ts", "R100\tpackages/old.ts\tpackages/new.ts", "A\tREADME.md"].join("\n"),
    );
    expect(files).toEqual([
      { status: "M", path: "packages/a.ts" },
      { status: "R", oldPath: "packages/old.ts", path: "packages/new.ts" },
      { status: "A", path: "README.md" },
    ]);
  });

  it("中文路径即使被 git 加引号也能还原，规则才能对上", () => {
    const quoted =
      '"docs/repowiki/06-ACP-\\345\\244\\247\\350\\204\\221\\344\\270\\216\\345\\211\\257\\346\\234\\254.md"';
    expect(unquoteGitPath(quoted)).toBe("docs/repowiki/06-ACP-大脑与副本.md");
    expect(parseNameStatus(`M\t${quoted}`)).toEqual([
      { status: "M", path: "docs/repowiki/06-ACP-大脑与副本.md" },
    ]);
  });

  it("未加引号的路径原样返回，转义字符按 C 规则还原", () => {
    expect(unquoteGitPath("docs/a.md")).toBe("docs/a.md");
    expect(unquoteGitPath('"a\\tb\\"c"')).toBe('a\tb"c');
    expect(unquoteGitPath(undefined)).toBe("");
  });

  it("新增行带上文件路径，跳过 +++ 文件头", () => {
    const diff = [
      "+++ b/packages/a.ts",
      "+const x = process.env.NEW_FLAG;",
      "+++ b/scripts/x.mjs",
      "+if (process.env.NEW_FLAG) {}",
    ].join("\n");
    expect(parseAddedLines(diff)).toEqual([
      "+packages/a.ts\tconst x = process.env.NEW_FLAG;",
      "+scripts/x.mjs\tif (process.env.NEW_FLAG) {}",
    ]);
  });

  it("删除文件（+++ /dev/null）后的行不算新增", () => {
    expect(parseAddedLines(["+++ /dev/null", "+x"].join("\n"))).toEqual([]);
  });

  it("合成规则输入：状态行 + 新增行", () => {
    const input = toRuleInput([{ status: "M", path: "a.ts" }], ["+a.ts\tx"]);
    expect(input).toEqual(["M a.ts", "+a.ts\tx"]);
  });

  it("从文档条目取路径，忽略章节说明", () => {
    expect(docPathOf("docs/repowiki/05-daemon.md（会话管理章节）")).toBe(
      "docs/repowiki/05-daemon.md",
    );
    expect(docPathOf("docs/使用指南/命令一览.md 命令一览")).toBe("docs/使用指南/命令一览.md");
    expect(docPathOf("docs/使用指南/速查-数据目录与环境变量.md 环境变量表")).toBe(
      "docs/使用指南/速查-数据目录与环境变量.md",
    );
    expect(docPathOf("llms.txt")).toBe("llms.txt");
  });

  it("git ls-files 的 C 风格引号路径先还原，空行与目录项丢掉", () => {
    const quoted =
      '"docs/repowiki/06-ACP-\\345\\244\\247\\350\\204\\221\\344\\270\\216\\345\\211\\257\\346\\234\\254.md"';
    expect(parseLsFiles([quoted, "", "scripts/", "docs/x.md"].join("\n"))).toEqual([
      "docs/repowiki/06-ACP-大脑与副本.md",
      "docs/x.md",
    ]);
  });

  it("未跟踪文件只有落在文档/源码/脚本或根入口文档里才算在范围内", () => {
    expect(isUntrackedInScope("docs/x.md")).toBe(true);
    expect(isUntrackedInScope("packages/wechat-daemon/src/a.ts")).toBe(true);
    expect(isUntrackedInScope("scripts/x.mjs")).toBe(true);
    expect(isUntrackedInScope("README.md")).toBe(true);
    expect(isUntrackedInScope("TASK_NOTES.md")).toBe(false);
  });
});

describe("doc-impact 豁免", () => {
  it("豁免声明：合法与非法理由", () => {
    expect(parseEscapeHatch("Docs-Impact: none — Pure refactor")).toMatchObject({
      status: "none",
      valid: true,
    });
    expect(parseEscapeHatch("Docs-Impact: none — 时间不够")).toMatchObject({ valid: false });
    expect(parseEscapeHatch("普通提交信息")).toBeNull();
  });

  it("豁免声明（环境变量）：只写理由也能解析", () => {
    expect(parseEscapeHatchEnv("none — Pure refactor")).toMatchObject({
      status: "none",
      valid: true,
    });
    expect(parseEscapeHatchEnv("Docs-Impact: none — Test update")).toMatchObject({
      status: "none",
      valid: true,
    });
    expect(parseEscapeHatchEnv("none — 时间不够")).toMatchObject({ valid: false });
    expect(parseEscapeHatchEnv("")).toBeNull();
  });

  it("多提交分支不认最近一次提交的豁免", () => {
    expect(
      readEscapeHatch({
        staged: false,
        allowCommitMessage: false,
        lastCommitMessage: "Docs-Impact: none — Comment only",
        env: {},
      }),
    ).toBeNull();
  });

  it("--staged 时不读提交信息，只认 DOCS_IMPACT", () => {
    expect(
      readEscapeHatch({
        staged: true,
        lastCommitMessage: "Docs-Impact: none — Comment only",
        env: {},
      }),
    ).toBeNull();
    expect(
      readEscapeHatch({ staged: true, env: { DOCS_IMPACT: "none — Test update" } }),
    ).toMatchObject({ status: "none", valid: true });
  });

  it("单提交但工作区有未提交改动、或有范围内的未跟踪文件时，提交信息也不覆盖本次 diff", () => {
    expect(commitMessageCoversDiff({ commitCount: 1, dirty: false })).toBe(true);
    expect(commitMessageCoversDiff({ commitCount: 1, dirty: true })).toBe(false);
    expect(commitMessageCoversDiff({ commitCount: 2, dirty: false })).toBe(false);
    expect(commitMessageCoversDiff({ commitCount: 1, dirty: false, untrackedInScope: false })).toBe(
      true,
    );
    expect(commitMessageCoversDiff({ commitCount: 1, dirty: false, untrackedInScope: true })).toBe(
      false,
    );
  });

  it("单提交范围仍认提交信息；env 显式声明始终生效", () => {
    expect(
      readEscapeHatch({
        staged: false,
        allowCommitMessage: true,
        lastCommitMessage: "Docs-Impact: none — Comment only",
        env: {},
      }),
    ).toMatchObject({ status: "none", valid: true });
    expect(
      readEscapeHatch({
        staged: false,
        allowCommitMessage: false,
        lastCommitMessage: "",
        env: { DOCS_IMPACT_MESSAGE: "none — Pure refactor" },
      }),
    ).toMatchObject({ status: "none", valid: true });
  });
});

describe("doc-impact 规则匹配", () => {
  const ids = (lines) => matchRules(RULES, lines).map((rule) => rule.id);
  const rule = (id) => RULES.find((r) => r.id === id);

  it("只保留三条规则", () => {
    expect(RULES.map((r) => r.id)).toEqual(["env-var", "cli-command", "new-doc"]);
  });

  it("环境变量只在包源码里触发", () => {
    expect(ids(["+packages/wechat-daemon/src/a.ts\tprocess.env.NEW_FLAG"])).toEqual(["env-var"]);
    expect(ids(["+scripts/guard.mjs\tprocess.env.NEW_FLAG"])).toEqual([]);
    expect(ids(["+packages/wechat-daemon/src/a.ts\tprocess.env.lower"])).toEqual([]);
  });

  it("env-var 两篇环境变量表文档改任意一篇即可", () => {
    const r = rule("env-var");
    expect(r.anyOf).toBe(true);
    expect(missingDocs(r, new Set(["docs/repowiki/09-配置项与环境变量.md"]))).toEqual([]);
    expect(missingDocs(r, new Set(["docs/使用指南/速查-数据目录与环境变量.md"]))).toEqual([]);
    expect(missingDocs(r, new Set(["README.md"]))).toEqual([
      "docs/使用指南/速查-数据目录与环境变量.md",
      "docs/repowiki/09-配置项与环境变量.md",
    ]);
  });

  it("CLI 分派文件里新增 case 触发 cli-command，要求改命令一览", () => {
    expect(ids(['+packages/wechat-daemon/src/cli/manage.ts\t    case "doctor":'])).toEqual([
      "cli-command",
    ]);
    expect(ids(['+packages/wechat-daemon/src/daemon/other.ts\t    case "doctor":'])).toEqual([]);
    expect(ids(["+packages/wechat-daemon/src/cli/manage.ts\tconst x = 1;"])).toEqual([]);
    expect(
      ids(['+packages/wechat-daemon/src/ipc/chat-command-specs.ts\t    id: "doctor"']),
    ).toEqual([]);
    const r = rule("cli-command");
    expect(missingDocs(r, new Set())).toEqual(["docs/使用指南/命令一览.md"]);
    expect(missingDocs(r, new Set(["docs/使用指南/命令一览.md"]))).toEqual([]);
  });

  it("新增 docs/ 下的 md 触发 new-doc，两个索引都要改", () => {
    expect(ids(["A docs/使用指南/新文档.md"])).toEqual(["new-doc"]);
    expect(ids(["M docs/使用指南/新手教程.md"])).toEqual([]);
    expect(ids(["A docs/a.txt"])).toEqual([]);
    expect(ids(["R docs/old.md docs/new.md"])).toEqual([]);
    const r = rule("new-doc");
    expect(missingDocs(r, new Set(["docs/README.md"]))).toEqual(["llms.txt"]);
    expect(missingDocs(r, new Set(["docs/README.md", "llms.txt"]))).toEqual([]);
  });

  it("规则声明 files 时只把这些目录里的行交给 trigger", () => {
    const scoped = {
      id: "scoped",
      files: ["packages/wechat-daemon/src/"],
      trigger: (lines) => lines.length > 0,
      docs: [],
    };
    expect(matchRules([scoped], ["M packages/wechat-mcp/src/a.ts"])).toEqual([]);
    expect(matchRules([scoped], ["+packages/wechat-daemon/src/a.ts\tx"])).toEqual([scoped]);
  });

  it("其它改动不再触发规则", () => {
    expect(
      ids([
        "R packages/wechat-daemon/src/acp/acp-brain.ts",
        "A scripts/new-guard.mjs",
        "A packages/wechat-daemon/src/agents/definitions/acme.json",
        '+packages/wechat-daemon/package.json\t  "version": "1.6.1",',
      ]),
    ).toEqual([]);
  });
});

describe("check-agent-docs", () => {
  it("解析内置定义：name 必须与文件名一致", () => {
    expect(parseDefinition('{"name":"kiro"}', "kiro.json").name).toBe("kiro");
    expect(parseDefinition('{"name":"claude-code"}', "claude-code.json").name).toBe("claude-code");
    expect(() => parseDefinition('{"name":"acme"}', "kiro.json")).toThrow("文件名不一致");
    expect(() => parseDefinition("{}", "acme.json")).toThrow("缺少非空的 name");
    expect(() => parseDefinition("{", "acme.json")).toThrow("JSON 解析失败");
  });

  it("按文件名归一化匹配文档", () => {
    expect(normName("claude-code")).toBe(normName("ClaudeCode"));
    const docs = [{ file: "docs/接入方案/接入-ClaudeCode.md", text: "..." }];
    expect(findDocForPreset("claude-code", docs)?.file).toBe("docs/接入方案/接入-ClaudeCode.md");
  });

  it("文件名对不上时只接受唯一一篇正文提到 agent 名的文档", () => {
    const one = [
      { file: "docs/接入方案/接入-A.md", text: "这里讲 acme 的接入" },
      { file: "docs/接入方案/接入-B.md", text: "无关" },
    ];
    expect(findDocForPreset("acme", one)?.file).toBe("docs/接入方案/接入-A.md");
    const two = [
      { file: "docs/接入方案/接入-A.md", text: "acme" },
      { file: "docs/接入方案/接入-B.md", text: "也提到 acme" },
    ];
    expect(findDocForPreset("acme", two)).toBeNull();
    expect(findDocForPreset("acme", [{ file: "docs/接入方案/接入-A.md", text: "acme-pro" }])).toBe(
      null,
    );
  });
});

describe("gen-docs-tables", () => {
  it("提取默认值：字符串、数字、空串与不可判定", () => {
    expect(extractDefault('const a = process.env.X ?? "y";', "X")).toBe("y");
    expect(extractDefault("const a = Number(process.env.X) || 120_000;", "X")).toBe("120000");
    expect(extractDefault('const a = process.env.X ?? "";', "X")).toBe("");
    expect(extractDefault('const a = process.env.X?.trim() || read() || "";', "X")).toBeNull();
  });

  it("CLI 命令过滤 flag 别名", () => {
    const source = 'case "version":\ncase "--version":\ncase "brain":';
    expect(collectCliCommands(source)).toEqual(["brain", "version"]);
  });

  it("微信指令取 zh 与 brief", () => {
    const source = 'id: "mcp.add",\n section: "mcp",\n zh: "加载 <名字>",\n brief: "加载一个 MCP",';
    expect(collectWechatCommands(source)).toEqual([
      { id: "mcp.add", zh: "加载 <名字>", brief: "加载一个 MCP" },
    ]);
  });

  it("表格比较忽略 oxfmt 的单元格填充与分隔行宽度", () => {
    const compact = "| 变量 | 默认 |\n|:---|:---:|\n| `A` | — |";
    const padded =
      "| 变量         | 默认    |\n| :----------- | :-----: |\n| `A`          | —       |";
    expect(normalizeTableBlock(padded)).toBe(normalizeTableBlock(compact));
  });

  it("表格比较仍能看出内容与对齐差异", () => {
    expect(normalizeTableBlock("| a |")).not.toBe(normalizeTableBlock("| b |"));
    expect(normalizeTableBlock("|:---|")).not.toBe(normalizeTableBlock("|:---:|"));
  });

  it("表格：空串默认值显示为双引号", () => {
    const table = renderEnvVarsTable([
      { name: "A", defaultValue: null, location: "x.ts:1" },
      { name: "B", defaultValue: "", location: "x.ts:2" },
    ]);
    expect(table).toContain("| `A` | — |");
    expect(table).toContain('| `B` | `""` |');
  });

  it("预设行解析 bin 与 args（空 args 显示为 —）", () => {
    expect(
      parsePresetRows([
        { name: "acme", bin: "acme-cli", args: ["acp", "--yolo"] },
        { name: "bridge", bin: "acme-bridge", args: [] },
      ]),
    ).toEqual([
      { name: "acme", bin: "acme-cli", args: "acp --yolo" },
      { name: "bridge", bin: "acme-bridge", args: "—" },
    ]);
  });

  it("标记块替换与提取可往返", () => {
    const original = "before\n<!-- BEGIN:auto x -->\nold\n<!-- END:auto x -->\nafter";
    const replaced = replaceBlock(original, "x", "new");
    expect(replaced).toContain("new");
    expect(extractBlock(replaced, "x")).toBe("new");
    expect(replaceBlock("no marker", "x", "new")).toBeNull();
  });
});
