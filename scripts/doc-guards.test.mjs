import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  GIT_MAX_BUFFER,
  commitMessageCoversDiff,
  docPathOf,
  isUntrackedInScope,
  matchRules,
  missingDocs,
  missingMentions,
  parseAddedLines,
  parseLsFiles,
  parseEscapeHatch,
  parseEscapeHatchEnv,
  parseNameStatus,
  readEscapeHatch,
  toRuleInput,
  unquoteGitPath,
} from "./doc-impact.mjs";
import { RULES, statusPath } from "./doc-impact.rules.mjs";
import { parseDefinition } from "./agent-definitions.mjs";
import {
  CHECKED_FIELDS,
  findDocForPreset,
  missingFieldMentions,
  normName,
} from "./check-agent-docs.mjs";
import {
  docRefExists,
  isDocRefCandidate,
  isHistoricalDoc,
  scanDocRefs,
} from "./check-doc-refs.mjs";
import {
  collectCliCommands,
  collectCliHelp,
  collectWechatCommands,
  countDaemonSources,
  extractBlock,
  extractDefault,
  mergeEnvVarEntry,
  normalizeTableBlock,
  parsePresetRows,
  renderDaemonFileCount,
  renderCliIndex,
  renderCliTable,
  renderWechatTable,
  assertWechatParamNotesCovered,
  assertParamNotesCovered,
  renderEnvVarsTable,
  replaceBlock,
} from "./gen-docs-tables.mjs";

/** 临时仓库根：只放本用例需要的文件。 */
function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wemind-doc-guards-"));
}

function writeFile(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

describe("doc-impact 解析", () => {
  it("git diff 缓冲大于 Node 默认 1MB（大分支不再 ENOBUFS）", () => {
    expect(GIT_MAX_BUFFER).toBeGreaterThan(1024 * 1024);
  });

  it("从状态行取路径：新增行返回空串", () => {
    expect(statusPath("M packages/a.ts")).toBe("packages/a.ts");
    expect(statusPath("R docs/new.md")).toBe("docs/new.md");
    expect(statusPath("+packages/a.ts\tx")).toBe("");
    expect(statusPath("")).toBe("");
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

  it("重命名只把新路径写进状态行，旧路径不参与匹配", () => {
    const input = toRuleInput([{ status: "R", oldPath: "docs/old.md", path: "docs/new.md" }], []);
    expect(input).toEqual(["R docs/new.md"]);
  });

  it("从文档条目取路径，忽略章节说明", () => {
    expect(docPathOf("docs/repowiki/05-daemon.md（会话管理章节）")).toBe(
      "docs/repowiki/05-daemon.md",
    );
    expect(docPathOf("docs/使用指南/命令参考.md 命令参考")).toBe("docs/使用指南/命令参考.md");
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
  const triggered = (files, addedLines = []) =>
    matchRules(RULES, toRuleInput(files, addedLines)).map((rule) => rule.id);
  const file = (status, p) => ({ status, path: p });
  const rule = (id) => RULES.find((r) => r.id === id);

  it("规则表就是这 16 条，每条都有 why，docs 不指向 AGENTS.md", () => {
    expect(RULES.map((r) => r.id)).toEqual([
      "env-var",
      "preset",
      "agent-definition-fields",
      "cli-command",
      "data-file",
      "behavior-session",
      "behavior-worker",
      "behavior-brain",
      "brain-split",
      "script",
      "new-doc",
      "release",
      "restructure",
      "build-config",
      "new-module",
      "manual-feature-list",
    ]);
    for (const r of RULES) {
      expect(r.why.length).toBeGreaterThan(0);
      expect(r.docs.length).toBeGreaterThan(0);
      expect(r.docs.join("\n")).not.toMatch(/AGENTS\.md/);
    }
  });

  it("env-var：包源码里新增 process.env / parentEnv 才触发，要求两篇表任一篇", () => {
    expect(ids(["+packages/wechat-daemon/src/a.ts\tprocess.env.NEW_FLAG"])).toEqual(["env-var"]);
    expect(ids(["+packages/wechat-daemon/src/a.ts\tparentEnv.NEW_FLAG"])).toEqual(["env-var"]);
    expect(ids(["+scripts/guard.mjs\tprocess.env.NEW_FLAG"])).toEqual([]);
    expect(ids(["+packages/wechat-daemon/src/a.ts\tprocess.env.lower"])).toEqual([]);
    const r = rule("env-var");
    expect(r.anyOf).toBe(true);
    expect(missingDocs(r, new Set(["docs/repowiki/09-配置项与环境变量.md"]))).toEqual([]);
    expect(missingDocs(r, new Set(["docs/使用指南/速查-数据目录与环境变量.md"]))).toEqual([]);
    expect(missingDocs(r, new Set(["README.md"]))).toEqual([
      "docs/使用指南/速查-数据目录与环境变量.md",
      "docs/repowiki/09-配置项与环境变量.md",
    ]);
  });

  it("preset：改定义 JSON 触发，要求接入总览、已知坑与两处索引", () => {
    const presetFile = "packages/wechat-daemon/src/agents/definitions/acme.json";
    expect(triggered([file("A", presetFile)])).toEqual([
      "preset",
      "data-file",
      "manual-feature-list",
    ]);
    expect(
      triggered([file("M", "packages/wechat-daemon/src/agents/definitions/README.md")]),
    ).toEqual([]);
    const r = rule("preset");
    expect(missingDocs(r, new Set([presetFile]))).toEqual([
      "docs/接入方案/接入其它-ACP-Agent.md",
      "docs/ai/已知坑.md",
      "docs/README.md",
      "llms.txt",
    ]);
  });

  it("agent-definition-fields：只认 agent-definition.ts", () => {
    expect(triggered([file("M", "packages/wechat-daemon/src/agents/agent-definition.ts")])).toEqual(
      ["agent-definition-fields"],
    );
    expect(
      triggered([file("M", "packages/wechat-daemon/src/agents/agent-definitions-extra.ts")]),
    ).toEqual([]);
    expect(missingDocs(rule("agent-definition-fields"), new Set())).toEqual([
      "docs/接入方案/接入其它-ACP-Agent.md",
    ]);
  });

  it("cli-command：manage.ts 里新增 case 触发，要求改命令参考", () => {
    expect(ids(['+packages/wechat-daemon/src/cli/manage.ts\t    case "doctor":'])).toEqual([
      "cli-command",
    ]);
    expect(ids(['+packages/wechat-daemon/src/daemon/other.ts\t    case "doctor":'])).toEqual([]);
    expect(ids(["+packages/wechat-daemon/src/cli/manage.ts\tconst x = 1;"])).toEqual([]);
    expect(
      ids(['+packages/wechat-daemon/src/ipc/chat-command-specs.ts\t    id: "doctor"']),
    ).toEqual([]);
    expect(missingDocs(rule("cli-command"), new Set())).toEqual(["docs/使用指南/命令参考.md"]);
    expect(missingDocs(rule("cli-command"), new Set(["docs/使用指南/命令参考.md"]))).toEqual([]);
  });

  it("data-file：store / *-store.ts / 路径与安装文件 / 定义 JSON 触发", () => {
    const cases = [
      "packages/wechat-ilink-core/src/store/accounts.ts",
      "packages/wechat-daemon/src/sessions/session-store.ts",
      "packages/wechat-daemon/src/agents/agent-paths.ts",
      "packages/wechat-daemon/src/agents/agent-install.ts",
      "packages/wechat-daemon/src/agents/definitions/acme.json",
    ];
    for (const p of cases) expect(triggered([file("M", p)])).toContain("data-file");
    expect(triggered([file("M", "packages/wechat-daemon/src/daemon/access.ts")])).toEqual([]);
    expect(missingDocs(rule("data-file"), new Set())).toEqual([
      "docs/repowiki/08-数据存储与多账号.md",
      "docs/使用指南/速查-数据目录与环境变量.md",
    ]);
  });

  it("behavior-session / worker / brain / brain-split：按文件名触发", () => {
    expect(
      triggered([file("M", "packages/wechat-daemon/src/sessions/session-manager.ts")]),
    ).toEqual(["behavior-session"]);
    expect(triggered([file("M", "packages/wechat-daemon/src/sessions/session-store.ts")])).toEqual([
      "data-file",
    ]);
    expect(triggered([file("M", "packages/wechat-daemon/src/tasks/worker-pool.ts")])).toEqual([
      "behavior-worker",
    ]);
    expect(triggered([file("A", "packages/wechat-daemon/src/tasks/worker-pool.test.ts")])).toEqual(
      [],
    );
    expect(triggered([file("M", "packages/wechat-daemon/src/acp/brain-acp.ts")])).toEqual([
      "behavior-brain",
    ]);
    expect(triggered([file("M", "packages/wechat-daemon/src/agents/brain-config.ts")])).toEqual([
      "brain-split",
    ]);
    expect(missingDocs(rule("behavior-worker"), new Set())).toEqual([
      "docs/repowiki/07-远程任务-Worker.md",
      "docs/ai/已知坑.md",
    ]);
    expect(missingDocs(rule("brain-split"), new Set())).toEqual([
      "docs/repowiki/06-ACP-大脑与副本.md",
    ]);
  });

  it("script：改 scripts/*.mjs|*.ps1 触发，anyOf 三篇开发/运维文档", () => {
    expect(triggered([file("M", "scripts/check-doc-refs.mjs")])).toEqual(["script"]);
    expect(triggered([file("M", "scripts/gen-docs-tables.ps1")])).toEqual(["script"]);
    expect(triggered([file("M", "scripts/sub/helper.mjs")])).toEqual([]);
    expect(rule("script").anyOf).toBe(true);
    expect(missingDocs(rule("script"), new Set(["docs/repowiki/11-开发指南.md"]))).toEqual([]);
    expect(missingDocs(rule("script"), new Set())).toEqual([
      "docs/repowiki/11-开发指南.md",
      "docs/repowiki/10-部署与运维.md",
      "docs/部署与运维/daemon-常驻原理.md",
    ]);
  });

  it("new-doc：新增或重命名 docs 下的 md 触发，rename 认新路径", () => {
    expect(ids(["A docs/使用指南/新文档.md"])).toEqual(["new-doc"]);
    expect(ids(["M docs/使用指南/新手教程.md"])).toEqual([]);
    expect(ids(["A docs/a.txt"])).toEqual([]);
    const renamed = toRuleInput(parseNameStatus("R100\tdocs/旧/旧文档.md\tdocs/新/新文档.md"), []);
    expect(renamed).toEqual(["R docs/新/新文档.md"]);
    expect(ids(renamed)).toContain("new-doc");
    const movedOut = toRuleInput(parseNameStatus("R100\tdocs/old.md\tdocs/old.txt"), []);
    expect(ids(movedOut)).not.toContain("new-doc");
    const r = rule("new-doc");
    expect(missingDocs(r, new Set(["docs/README.md"]))).toEqual(["llms.txt"]);
    expect(missingDocs(r, new Set(["docs/README.md", "llms.txt"]))).toEqual([]);
  });

  it("release：根/包 package.json 的 version 行变化触发", () => {
    const pkg = "packages/wechat-daemon/package.json";
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "version": "1.6.1",`])).toEqual(["release"]);
    expect(
      triggered([file("M", "package.json")], ['+package.json\t  "version": "1.0.2",']),
    ).toEqual(["release"]);
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "name": "wemind",`])).toEqual([]);
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "scripts": {`])).toEqual([]);
    expect(
      triggered([file("M", "package-lock.json")], ['+package-lock.json\t  "version": "1.0.2",']),
    ).toEqual([]);
    expect(missingDocs(rule("release"), new Set())).toEqual([
      "docs/发布与变更记录/CHANGELOG.md",
      "docs/发布与变更记录/如何发布新版本.md",
    ]);
  });

  it("restructure：代码重命名或 src 下增删合计 >5 触发", () => {
    expect(triggered([file("R", "packages/wechat-daemon/src/daemon/new.ts")])).toContain(
      "restructure",
    );
    // 只挪文档不改结构：不要求更新代码地图。
    expect(triggered([file("R", "docs/使用指南/远程任务（worker）.md")])).not.toContain(
      "restructure",
    );
    const many = Array.from({ length: 6 }, (_, i) =>
      file("A", `packages/wechat-daemon/src/m${i}.ts`),
    );
    expect(triggered(many)).toEqual(["restructure", "new-module"]);
    expect(triggered([file("A", "packages/wechat-daemon/src/one.ts")])).toEqual(["new-module"]);
    const five = Array.from({ length: 5 }, (_, i) =>
      file("D", `packages/wechat-daemon/src/old${i}.ts`),
    );
    expect(triggered(five)).toEqual([]);
    expect(missingDocs(rule("restructure"), new Set(["docs/ai/代码地图.md"]))).toEqual([]);
  });

  it("build-config：只认构建相关字段变化", () => {
    const pkg = "packages/wechat-daemon/package.json";
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "main": "./dist/index.js",`])).toEqual([
      "build-config",
    ]);
    expect(
      triggered(
        [file("M", "packages/wechat-daemon/tsdown.config.ts")],
        ["+packages/wechat-daemon/tsdown.config.ts\t\talwaysBundle: [/@wemind/],"],
      ),
    ).toEqual(["build-config"]);
    expect(
      triggered([file("M", "tsconfig.base.json")], ['+tsconfig.base.json\t  "noEmit": true,']),
    ).toEqual(["build-config"]);
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "name": "wemind",`])).toEqual([]);
    expect(triggered([file("M", pkg)], [`+${pkg}\t  "scripts": {`])).toEqual([]);
    expect(missingDocs(rule("build-config"), new Set(["README.md"]))).toEqual([]);
  });

  it("new-module：src 下新增的非测试 .ts 触发，改名/测试/其它目录不触发", () => {
    expect(ids(["A packages/wechat-daemon/src/new-mod.ts"])).toEqual(["new-module"]);
    expect(ids(["A packages/wechat-daemon/src/daemon/boot/new-mod.ts"])).toEqual(["new-module"]);
    expect(ids(["M packages/wechat-daemon/src/new-mod.ts"])).toEqual([]);
    expect(ids(["A packages/wechat-daemon/src/new-mod.test.ts"])).toEqual([]);
    expect(ids(["A packages/wechat-mcp/src/new-mod.ts"])).toEqual([]);
    expect(ids(["A scripts/new-mod.mjs"])).toEqual(["script"]);
    expect(missingDocs(rule("new-module"), new Set(["docs/ai/代码地图.md"]))).toEqual([]);
  });

  it("new-module：代码地图正文出现 basename 才算收录", () => {
    const lines = toRuleInput(
      [{ status: "A", path: "packages/wechat-daemon/src/daemon/new-mod.ts" }],
      [],
    );
    const root = tempRoot();
    writeFile(root, "docs/ai/代码地图.md", "新增 `new-mod.ts`。\n");
    expect(missingMentions(rule("new-module"), lines, root)).toEqual([]);
    writeFile(root, "docs/ai/代码地图.md", "没有提到。\n");
    expect(missingMentions(rule("new-module"), lines, root)).toEqual(["new-mod.ts"]);
    const testFile = toRuleInput(
      [{ status: "A", path: "packages/wechat-daemon/src/daemon/new-mod.test.ts" }],
      [],
    );
    expect(missingMentions(rule("new-module"), testFile, root)).toEqual([]);
    expect(missingMentions(rule("new-module"), lines, tempRoot())).toEqual(["new-mod.ts"]);
  });

  it("manual-feature-list：命令、MCP 工具、内置 Agent 变了要求同步功能清单", () => {
    expect(ids(["M packages/wechat-daemon/src/ipc/chat-command-specs.ts"])).toEqual([
      "manual-feature-list",
    ]);
    expect(ids(["M packages/wechat-daemon/src/control-mcp/server/tools.ts"])).toEqual([
      "manual-feature-list",
    ]);
    expect(ids(["M packages/wechat-daemon/src/agents/definitions/kiro.json"])).toContain(
      "manual-feature-list",
    );
    expect(ids(["M packages/wechat-mcp/src/tools/send.ts"])).toEqual(["manual-feature-list"]);
    expect(ids(["M packages/wechat-daemon/src/daemon/turn/turn.ts"])).toEqual([]);
    const r = rule("manual-feature-list");
    expect(missingDocs(r, new Set(["docs/功能手册/功能清单.md"]))).toEqual([]);
  });

  it("改无关文件或只改注释时不触发任何规则", () => {
    expect(ids(["M packages/wechat-daemon/src/daemon/turn/turn.ts"])).toEqual([]);
    expect(ids(["+packages/wechat-daemon/src/daemon/turn/turn.ts\t// 只改注释"])).toEqual([]);
    expect(ids(["M docs/ai/已知坑.md", "+docs/ai/已知坑.md\t<!-- 只改注释 -->"])).toEqual([]);
    expect(ids(["A README.md"])).toEqual([]);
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

  it("只检查定义里存在的字段名，按非字母数字边界匹配", () => {
    expect(CHECKED_FIELDS).toEqual(["bin", "args", "mcpFormat", "restore"]);
    expect(
      missingFieldMentions({ bin: "acme", args: [], restore: true }, "字段 `bin` 与 `restore`"),
    ).toEqual(["args"]);
    expect(missingFieldMentions({ bin: "acme" }, "这里只写 binary")).toEqual(["bin"]);
    expect(missingFieldMentions({ name: "acme" }, "")).toEqual([]);
    expect(
      missingFieldMentions({ args: [], mcpFormat: "mcpServers" }, "args 和 mcpFormat"),
    ).toEqual([]);
  });
});

describe("check-doc-refs", () => {
  it("只认仓库路径写法，模板占位与相对文件名跳过", () => {
    expect(isDocRefCandidate("docs/x.md")).toBe(true);
    expect(isDocRefCandidate("packages/wechat-daemon/src/a.ts")).toBe(true);
    expect(isDocRefCandidate("README.md")).toBe(true);
    expect(isDocRefCandidate("docs/")).toBe(true);
    expect(isDocRefCandidate("a.md")).toBe(false);
    expect(isDocRefCandidate("docs/<name>.md")).toBe(false);
    expect(isDocRefCandidate("docs/*.md")).toBe(false);
    expect(isDocRefCandidate("https://x.test/a.md")).toBe(false);
  });

  it("路径存在性与别名表", () => {
    expect(docRefExists("packages/wechat-daemon/src/daemon/boot/index.ts")).toBe(true);
    expect(docRefExists("packages/wechat-daemon/src/index.ts")).toBe(true);
    expect(docRefExists("packages/wechat-daemon/src/not-here.ts")).toBe(false);
    const root = tempRoot();
    expect(docRefExists("packages/a.ts", root)).toBe(false);
    writeFile(root, "packages/a.ts", "");
    expect(docRefExists("packages/a.ts", root)).toBe(true);
  });

  it("历史设计文档整篇跳过", () => {
    expect(isHistoricalDoc("# 设计\n\n**状态**：历史实施记录（2026-11-06）")).toBe(true);
    expect(isHistoricalDoc("# 设计\n\n**状态**：现行")).toBe(false);
  });

  it("扫描：缺路径报错，排除历史文档、审查记录、CHANGELOG、围栏与 ignore 区间", () => {
    const root = tempRoot();
    writeFile(root, "docs/README.md", "");
    writeFile(root, "README.md", "见 `docs/README.md`，缺 `docs/missing-root.md`。\n");
    writeFile(root, "docs/guide.md", "存在 `packages/a.ts`，缺 `packages/missing.ts`。\n");
    writeFile(root, "packages/a.ts", "");
    writeFile(root, "docs/发布与变更记录/CHANGELOG.md", "`packages/old.ts`\n");
    writeFile(root, "docs/审查与质量记录/记录.md", "`packages/old.ts`\n");
    writeFile(root, "docs/设计文档/hist.md", "**状态**：历史实施记录\n`packages/old.ts`\n");
    writeFile(root, "docs/设计文档/live.md", "`docs/website.md` 与 `packages/live-missing.ts`\n");
    writeFile(root, "docs/fence.md", "```\n`packages/fenced.ts`\n```\n");
    writeFile(
      root,
      "docs/ignored.md",
      "<!-- doc-refs: ignore-start -->\n`packages/ignored.ts`\n<!-- doc-refs: ignore-end -->\n",
    );

    const { hits, refs } = scanDocRefs({ root });
    expect(hits.map((h) => h.span).sort()).toEqual([
      "docs/missing-root.md",
      "packages/live-missing.ts",
      "packages/missing.ts",
    ]);
    expect(refs).toBeGreaterThan(0);
  });

  it("没有可检查的路径时通过", () => {
    const root = tempRoot();
    writeFile(root, "docs/empty.md", "只有 `代码块` 与 `a.md`。\n");
    expect(scanDocRefs({ root })).toEqual({ hits: [], files: 1, refs: 0 });
  });
});

describe("gen-docs-tables", () => {
  it("提取默认值：字符串、数字、空串与不可判定", () => {
    expect(extractDefault('const a = process.env.X ?? "y";', "X")).toBe("y");
    expect(extractDefault("const a = Number(process.env.X) || 120_000;", "X")).toBe("120000");
    expect(extractDefault('const a = process.env.X ?? "";', "X")).toBe("");
    expect(extractDefault('const a = process.env.X?.trim() || read() || "";', "X")).toBeNull();
  });

  it("同一变量多处出现时补上后出现的默认值", () => {
    const first = { name: "WECHAT_ACCOUNT", defaultValue: null, location: "cli.ts:1" };
    const declaration = { name: "WECHAT_ACCOUNT", defaultValue: "default", location: "core.ts:2" };
    expect(mergeEnvVarEntry(first, declaration)).toEqual(declaration);
    expect(mergeEnvVarEntry(declaration, first)).toEqual(declaration);
  });

  it("CLI 命令过滤 flag 别名", () => {
    const source = 'case "version":\ncase "--version":\ncase "brain":';
    expect(collectCliCommands(source)).toEqual(["brain", "version"]);
  });

  it("命令表从 helpText() 取写法与作用，续行会拼上", () => {
    const source = `export function helpText() {
  return \`用法: wemind <command>

  login [--label 名] [--start]   一条命令完成扫码登录
  log [key|label] [--lines N]
                                 看日志尾部
\`;
}
// 入口由 cli.ts 调用`;
    const rows = collectCliHelp(source);
    expect(rows[0]).toEqual({
      usage: "login [--label 名] [--start]",
      desc: "一条命令完成扫码登录",
    });
    expect(rows[1]).toEqual({ usage: "log [key|label] [--lines N]", desc: "看日志尾部" });
  });

  it("每条帮助占一行：命令、参数说明、作用、示例四列齐全", () => {
    const usage = "log [key|label] [--lines N] [--errors] [--file N]";
    const table = renderCliTable(["log"], [{ usage, desc: "看日志尾部" }]);
    expect(table).toContain("| 命令 | 参数 | 作用 | 示例 |");
    expect(table).toContain("| `log [key\\|label] [--lines N] [--errors] [--file N]` |");
    expect(table).toContain("`--errors`：");
    expect(table).toContain("`--lines`：");
    expect(table).toContain("| 看日志尾部 |");
    expect(table).toContain("wemind log --errors --lines 200");
  });

  it("参数说明按命令拆分，同名的 --label 各写各的", () => {
    const table = renderCliTable(
      ["login", "adopt"],
      [
        { usage: "login [--label 名] [--start] [--default|--no-default]", desc: "登录" },
        { usage: "adopt <key> [--label 名]", desc: "登记" },
      ],
    );
    expect(table).toContain("`--label`：给这次登录");
    expect(table).toContain("`--label`：给登记进来");
  });

  it("代码里有参数但没写说明时报错", () => {
    expect(() => renderCliTable(["log"], [{ usage: "log [--mystery]", desc: "看日志" }])).toThrow(
      /--mystery/,
    );
  });

  it("缺示例时报错，避免表格留空", () => {
    expect(() =>
      renderCliTable(["log"], [{ usage: "log [--errors] [--json]", desc: "看日志" }]),
    ).toThrow(/示例/);
  });

  it("说明里写了代码里没有的参数时报错", () => {
    expect(() => assertParamNotesCovered(new Set())).toThrow(/找不到对应参数/);
  });

  it("同一段写法出现两次只留一行", () => {
    const table = renderCliTable(
      ["list"],
      [
        { usage: "list", desc: "列出账号" },
        { usage: "list", desc: "列出账号" },
      ],
    );
    expect(table.match(/\| `list` \|/g)).toHaveLength(1);
  });

  it("case 分支没有帮助文案时报错，避免命令表悄悄漏项", () => {
    expect(() => renderCliTable(["mystery"], [])).toThrow(/mystery/);
  });

  it("命令清单覆盖所有命令，多一个少一个都报错", () => {
    const index = renderCliIndex(["login", "start"], [{ usage: "log [--errors]", desc: "看日志" }]);
    expect(index).toContain("| 分组 | 命令 |");
    expect(index).toContain("`login`");
    expect(index).toContain("`log`");
    // 少一条：命令没分组
    expect(() => renderCliIndex(["mystery"], [], { strict: true })).toThrow(/没有分组/);
    // 多一条：分组里写了不存在的命令
    expect(() => renderCliIndex([], [{ usage: "log", desc: "看日志" }], { strict: true })).toThrow(
      /不存在/,
    );
  });

  it("微信指令收集全部写法，并带出 ownerOnly", () => {
    const source = [
      '    id: "mcp.add",',
      '    section: "mcp",',
      '    zh: "加载 <名字>",',
      '    brief: "加载一个 MCP",',
      '    variants: ["加载 <名字>", "load <名字>"],',
      "    match: (t) => null,",
    ].join("\n");
    expect(collectWechatCommands(source)).toEqual([
      {
        id: "mcp.add",
        section: "mcp",
        ownerOnly: false,
        zh: "加载 <名字>",
        cli: undefined,
        brief: "加载一个 MCP",
        variants: ["加载 <名字>", "load <名字>"],
      },
    ]);
  });

  it("微信指令收集支持跨行的 brief/zh/字段", () => {
    const source = [
      '    id: "task.stop",',
      '    section: "task",',
      "    zh:",
      '      "停止任务",',
      "    brief:",
      '      "停止任务：只叫停这一轮",',
      '    variants: ["停止任务", "停止任务 <编号>"],',
      "    match: (t) => null,",
    ].join("\n");
    expect(collectWechatCommands(source)).toEqual([
      {
        id: "task.stop",
        section: "task",
        ownerOnly: false,
        zh: "停止任务",
        cli: undefined,
        brief: "停止任务：只叫停这一轮",
        variants: ["停止任务", "停止任务 <编号>"],
      },
    ]);
  });

  it("微信指令表转义写法与说明里的竖线，避免把表格拆列", () => {
    const table = renderWechatTable([
      {
        id: "task.restore",
        section: "task",
        ownerOnly: false,
        brief: "恢复任务（<编号|关键词>）",
        variants: ["恢复任务 <编号|关键词>"],
      },
    ]);
    expect(table).toContain("`恢复任务 <编号\\|关键词>`");
    expect(table).toContain("恢复任务（<编号\\|关键词>）");
    const row = table.split("\n").find((line) => line.startsWith("| `恢复任务"));
    expect(row?.match(/(?<!\\)\|/g)).toHaveLength(4);
  });

  it("微信指令表把每种写法都列出来，并标出权限", () => {
    const table = renderWechatTable([
      {
        id: "brain.handoff",
        section: "brain",
        ownerOnly: true,
        brief: "生成摘要",
        variants: ["交接", "会话交接", "/handoff"],
      },
    ]);
    expect(table).toContain("`交接`、`会话交接`、`/handoff`");
    expect(table).toContain("生成摘要（仅登录者）");
    expect(table).toContain("### 大脑");
    expect(table).toContain("| 写法（任选一种，整条消息要完全一致） | 参数 | 作用 |");
  });

  it("微信指令表把参数说明排进同一行", () => {
    const table = renderWechatTable([
      {
        id: "misc.allowSensitive",
        section: "misc",
        ownerOnly: true,
        brief: "临时放行",
        variants: ["允许敏感文件", "允许敏感文件 <分钟>"],
      },
      {
        id: "workspace.reset",
        section: "brain",
        ownerOnly: true,
        brief: "恢复默认",
        variants: ["重置工作区"],
      },
    ]);
    expect(table).toContain("### 安全");
    expect(table).toContain("`<分钟>`：放行窗口");
    expect(table).toContain("| — | 恢复默认（仅登录者） |");
  });

  it("占位符没写说明时报错", () => {
    expect(() =>
      renderWechatTable([
        { id: "x", section: "misc", ownerOnly: false, brief: "", variants: ["做 <怪东西>"] },
      ]),
    ).toThrow(/<怪东西>/);
  });

  it("说明里写了代码里没有的占位符时报错", () => {
    expect(() => assertWechatParamNotesCovered(new Set())).toThrow(/找不到对应写法/);
  });

  it("微信指令没写 variants 时报错", () => {
    expect(() =>
      renderWechatTable([{ id: "x", section: "misc", ownerOnly: false, brief: "", variants: [] }]),
    ).toThrow(/variants/);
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

  it("daemon 文件数：只数一级目录、非测试源码与测试", () => {
    const root = tempRoot();
    writeFile(root, "packages/wechat-daemon/src/top.ts", "");
    writeFile(root, "packages/wechat-daemon/src/a/x.ts", "");
    writeFile(root, "packages/wechat-daemon/src/a/x.test.ts", "");
    writeFile(root, "packages/wechat-daemon/src/b/y.ts", "");
    writeFile(root, "packages/wechat-daemon/src/b/y.test.ts", "");
    const counts = countDaemonSources(root);
    expect(counts).toEqual({ topDirs: 2, sources: 3, tests: 2 });
    const line = renderDaemonFileCount(counts);
    expect(line).toContain("**2 个一级目录及其二级目录**");
    expect(line).toContain("3 个非测试源文件");
    expect(line).toContain("2 个与源码同目录的测试");
  });
});
