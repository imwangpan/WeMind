#!/usr/bin/env node
/**
 * 三张文档表格与 daemon 文件数的生成与校验。
 *
 * 为什么存在：同一张表写在多处，改一处不会报错，只有人肉比对才发现；文件数写死在文档里也一定会随着新增源码漂移。能从代码枚举的，就交给机器。
 *
 * 用法：
 *   node scripts/gen-docs-tables.mjs           重新生成标记块内的表格（会改文件）
 *   node scripts/gen-docs-tables.mjs --check   只比对，不一致 exit 1（CI / verify 用）
 *
 * 只生成可枚举的列（名字 / 默认 / 出处），不生成说明文字：
 * 散文靠人写，表格靠机器。标记块外的人写内容不会被覆盖。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { readBuiltinDefinitions } from "./agent-definitions.mjs";
import { CLI_EXAMPLES } from "./cli-examples.mjs";
import { PARAM_NOTES } from "./cli-param-notes.mjs";
import { WECHAT_PARAM_NOTES } from "./wechat-param-notes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS = {
  "env-vars": ["docs/repowiki/09-配置项与环境变量.md", "docs/使用指南/速查-数据目录与环境变量.md"],
  presets: ["docs/接入方案/接入其它-ACP-Agent.md"],
  "cli-commands": ["docs/使用指南/命令参考.md"],
  "wechat-commands": ["docs/使用指南/微信指令参考.md"],
  "daemon-files": ["docs/repowiki/05-daemon.md"],
  "cli-index": ["docs/使用指南/06-配置与数据.md"],
};

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function writeText(rel, text) {
  fs.writeFileSync(path.join(ROOT, rel), text, "utf8");
}

function listSourceFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      result.push(...listSourceFiles(abs));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      result.push(abs);
    }
  }
  // 按相对路径排序：fs.readdirSync 的顺序在 NTFS 与 ext4 上不同，不排序会让「变量首现位置」随 OS 变化。
  return result.sort((a, b) => {
    const ra = path.relative(dir, a).split(path.sep).join("/");
    const rb = path.relative(dir, b).split(path.sep).join("/");
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
}

/** 运行环境自带、不是 WeMind 配置项的变量：不进文档表。 */
const RUNTIME_ENV = new Set([
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOME",
  "TEMP",
  "TMP",
  "COMSPEC",
  "SHELL",
  "NODE_OPTIONS",
  "VSCODE_INSPECTOR_OPTIONS",
]);

/** 从一行里尽量取出该环境变量的默认值；取不到返回 null。 */
export function extractDefault(line, name) {
  // `[^;|]*?` 不能跨过 `||`：否则 `process.env.X?.trim() || read(...) || ""` 会误取到空串。
  const re = new RegExp(
    `process\\.env\\.${name}[^;|]*?(?:\\?\\?|\\|\\|)\\s*(?:"([^"]*)"|'([^']*)'|(-?\\d[\\d_]*))`,
  );
  const m = line.match(re);
  if (!m) return null;
  const value = m[1] ?? m[2] ?? m[3] ?? "";
  return value.replace(/_/g, "");
}

/** 同一变量多次出现时保留最早位置，但后出现的可解析默认值要补上（例如 CLI 先读、core 才声明默认）。 */
export function mergeEnvVarEntry(current, next) {
  return current.defaultValue === null && next.defaultValue !== null ? next : current;
}

/** 枚举 packages/* /src 下所有被读取的环境变量。 */
export function collectEnvVars() {
  const seen = new Map();
  const packagesDir = path.join(ROOT, "packages");
  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const srcDir = path.join(packagesDir, pkg.name, "src");
    if (!fs.existsSync(srcDir)) continue;
    for (const file of listSourceFiles(srcDir)) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        // 变量名允许大小写混合（Windows 的 SystemRoot），系统运行环境变量随后过滤。
        // `parentEnv.X` 也是 agent adapter 读取宿主环境变量的真实入口；
        // 只认 process.env 会让 KIRO_CLI_BIN 这类兼容变量从自动表里消失。
        for (const m of line.matchAll(/(?:process\.env|parentEnv)\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
          const name = m[1];
          if (RUNTIME_ENV.has(name)) continue;
          const next = {
            name,
            defaultValue: extractDefault(line, name),
            location: `${rel}:${index + 1}`,
          };
          const current = seen.get(name);
          seen.set(name, current ? mergeEnvVarEntry(current, next) : next);
        }
      });
    }
  }
  return [...seen.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** 从内置定义（已解析的 JSON）里提取表格行。 */
export function parsePresetRows(definitions) {
  return definitions.map((def) => {
    const args = Array.isArray(def.args) ? def.args.join(" ") : "";
    return { name: def.name, bin: def.bin ?? "—", args: args || "—" };
  });
}

/** 统计 daemon 源码树：一级目录数、非测试源文件数、测试文件数（含 .test.ts）。 */
export function countDaemonSources(root = ROOT) {
  const srcDir = path.join(root, "packages/wechat-daemon/src");
  const counts = { topDirs: 0, sources: 0, tests: 0 };
  if (!fs.existsSync(srcDir)) return counts;
  counts.topDirs = fs
    .readdirSync(srcDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).length;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".test.ts")) counts.tests += 1;
      else if (entry.name.endsWith(".ts")) counts.sources += 1;
    }
  };
  walk(srcDir);
  return counts;
}

export function renderDaemonFileCount(counts) {
  return `\`src/\` 是 **${counts.topDirs} 个一级目录及其二级目录**下的 ${counts.sources} 个非测试源文件（另有 ${counts.tests} 个与源码同目录的测试）。`;
}

/** CLI 子命令（manage.ts 的 case 分支，过滤 flag 别名）。 */
export function collectCliCommands(source) {
  const names = [...source.matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1]);
  const filtered = names.filter((n) => !n.startsWith("-"));
  return [...new Set(filtered)].sort();
}

/**
 * helpText() 里没写的命令，补一条「写法 + 做什么」。
 * 生成器发现 case 分支没有对应文案会直接报错，逼着补这里或补 helpText。
 */
const CLI_NOTES = {
  version: { usage: "version", desc: "打印版本号（`--version` / `-v` 同效）" },
  help: { usage: "help", desc: "打印这份帮助" },
  finalize: { usage: "finalize", desc: "旧流程兼容：把暂存的登录收进账号目录" },
  session: {
    usage: "session <list|new|resume|rename|delete> [参数]",
    desc: "会话列表 / 新建 / 恢复 / 重命名 / 删除，与微信里的指令等价",
  },
  task: {
    usage: 'task "<任务描述>" [--cwd 目录] [--agent <名字>] [<key|label>] [--json]',
    desc: "把一条任务交给后台 agent 跑",
  },
  "task-list": {
    usage: "task-list [<key|label>] [--json] [--limit N]",
    desc: "列出该账号的后台任务",
  },
  "task-status": {
    usage: "task-status [<key|label>]",
    desc: "任务表；没有 tasks.json 时退回旧的单任务状态文件",
  },
  "task-reply": {
    usage:
      'task-reply <编号> "正文" [<key|label>] [--from <编号>] [--expects-reply] [--request-id <id>] [--json]',
    desc: "给正在等你的任务回一句话",
  },
  "task-resume-all": {
    usage: "task-resume-all [<key|label>]",
    desc: "把所有「待继续」的任务接着跑起来",
  },
  "task-show": {
    usage: "task-show <编号> [<key|label>] [--json] [--full]",
    desc: "查看单条任务的状态、agent、轮次、工作目录、排队消息与最近输出",
  },
  "task-whoami": {
    usage: "task-whoami [<key|label>] [--task <编号>] [--json]",
    desc: "查询当前 CLI/MCP 进程所属的任务编号（WEMIND_TASK_ID 或父进程链），找不到返回 null",
  },
  "task-stop": {
    usage: "task-stop <编号|all> [<key|label>] [--json]",
    desc: "只叫停这一轮（不杀进程、不删记录，会话保留）",
  },
  "task-end": {
    usage: "task-end <编号|all> [<key|label>] [--json]",
    desc: "结束任务（杀进程 + 删记录，连「待继续」的一起清）",
  },
  "task-restore": {
    usage: "task-restore [编号|关键词] [<key|label>]",
    desc: "恢复已结束的任务：带编号直接接回原会话；带关键词或不带编号只列候选",
  },
  "task-handoff": {
    usage:
      "task-handoff <会话 ID> [<key|label>] [--agent <名字>] [--cwd <目录>] [--summary <摘要>]",
    desc: "把电脑上的本地 Agent 会话交给 WeMind，接回为「等你回复」任务（不自动运行）",
  },
  "task-computer-continue": {
    usage: "task-computer-continue <编号> [<key|label>]",
    desc: "把一条任务转回电脑继续（状态变为「待电脑继续」并给出本地恢复命令）",
  },
};

/**
 * 从 helpText() 里抽出「写法 + 做什么」：两空格缩进是新条目，更深的缩进是上一条的续行。
 * 这样命令表与 `wemind help` 用同一段文案，不会各写一份。
 */
export function collectCliHelp(source) {
  const from = source.indexOf("export function helpText");
  const to = source.indexOf("// 入口由 cli.ts 调用", from);
  const block = source.slice(from, to < 0 ? undefined : to);
  const rows = [];
  let current;
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const entry = /^ {2}(\S.*)$/.exec(line);
    if (entry) {
      const parts = entry[1].split(/ {3,}/);
      const name = parts[0].split(/\s+/)[0];
      // 跳过模板串里的 `return \`...` 这类行，只认真正的命令名。
      if (parts[0].includes("`") || !/^[a-z][a-z0-9-]*$/i.test(name)) continue;
      current = { usage: parts[0].trim(), desc: (parts[1] ?? "").trim() };
      rows.push(current);
    } else if (current && /^ {3,}\S/.test(line)) {
      current.desc = current.desc ? `${current.desc} ${line.trim()}` : line.trim();
    }
  }
  return rows;
}

/** 微信指令（chat-commands.ts 的 COMMAND_SPECS：zh + brief）。 */
export function collectWechatCommands(source) {
  const rows = [];
  const blocks = source.split(/\n(?= {4}id: ")/);
  for (const block of blocks) {
    const id = block.match(/^ {4}id: "([^"]+)"/)?.[1];
    if (!id) continue;
    const pick = (name) => {
      const m = block.match(
        new RegExp(String.raw`\n {4}${name}:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'),`, "s"),
      );
      return m ? m[1].slice(1, -1) : undefined;
    };
    const variantsBlock = block.match(/\n {4}variants: \[([\s\S]*?)\],\n/);
    const variants = variantsBlock
      ? [...variantsBlock[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1])
      : [];
    rows.push({
      id,
      section: pick("section"),
      ownerOnly: /\n {4}ownerOnly: true,/.test(block),
      zh: pick("zh"),
      cli: pick("cli"),
      brief: pick("brief"),
      variants,
    });
  }
  return rows;
}

const WECHAT_SECTION = {
  session: "会话",
  task: "任务",
  brain: "大脑",
  mcp: "MCP",
  misc: "其他",
};

/** 表格按「先会话、后任务…」排；工作区、配置、安全单列，别混进大脑里。 */
const WECHAT_SECTION_RANK = ["会话", "任务", "大脑", "工作区", "配置", "安全", "MCP", "其他"];

function wechatSectionOf(command) {
  if (command.id.startsWith("workspace.")) return "工作区";
  if (command.id === "wechat.config") return "配置";
  if (command.id === "misc.allowSensitive") return "安全";
  return WECHAT_SECTION[command.section] ?? command.section;
}

export function renderWechatTable(commands, options = {}) {
  const groups = new Map();
  const used = new Set();
  const sorted = [...commands].sort((a, b) => {
    const ra = WECHAT_SECTION_RANK.indexOf(wechatSectionOf(a));
    const rb = WECHAT_SECTION_RANK.indexOf(wechatSectionOf(b));
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
  });
  for (const command of sorted) {
    if (!command.variants.length) {
      throw new Error(`微信指令「${command.id}」没有 variants：请在 chat-command-specs.ts 补上`);
    }
    const forms = escapeCell(command.variants.map((v) => `\`${v}\``).join("、"));
    const params = [
      ...new Set(command.variants.flatMap((variant) => variant.match(/<[^>]+>/g) ?? [])),
    ];
    const notes = params.map((param) => {
      const note = WECHAT_PARAM_NOTES[param];
      if (!note) {
        throw new Error(
          `微信指令占位符「${param}」没有说明：请在 scripts/wechat-param-notes.mjs 补一条`,
        );
      }
      used.add(param);
      return `\`${param}\`：${note}`;
    });
    const section = wechatSectionOf(command);
    if (!groups.has(section)) groups.set(section, []);
    // 默认只有登录者一个人用；只有把别人加进白名单时才需要区分，所以不单列一列，
    // 只给少数账号级指令标一句，免得整列都是同一个值。
    const brief = command.ownerOnly ? `${command.brief}（仅登录者）` : command.brief;
    const notesCell = notes.length ? escapeCell(notes.join("<br>")) : "—";
    groups.get(section).push(`| ${forms} | ${notesCell} | ${escapeCell(brief)} |`);
  }
  if (options.strict) assertWechatParamNotesCovered(used);
  return [...groups]
    .map(([section, rows]) =>
      [
        `### ${section}`,
        "",
        "| 写法（任选一种，整条消息要完全一致） | 参数 | 作用 |",
        "|:---|:---|:---|",
        ...rows,
      ].join("\n"),
    )
    .join("\n\n");
}

/** 说明里写了、代码里已经没有这个占位符：提醒删掉，防止文档教人填一个不存在的坑。 */
export function assertWechatParamNotesCovered(used) {
  for (const key of Object.keys(WECHAT_PARAM_NOTES)) {
    if (used.has(key)) continue;
    throw new Error(`占位符说明「${key}」在 chat-command-specs.ts 里找不到对应写法，删掉这条说明`);
  }
}

function escapeCell(text) {
  return String(text).replace(/\|/g, "\\|");
}

export function renderEnvVarsTable(items) {
  const lines = ["| 变量 | 默认 | 出处 |", "|:---|:---|:---|"];
  for (const item of items) {
    let value = "—";
    if (item.defaultValue === "") value = '`""`';
    else if (item.defaultValue !== null) value = `\`${escapeCell(item.defaultValue)}\``;
    lines.push(`| \`${item.name}\` | ${value} | \`${item.location}\` |`);
  }
  return lines.join("\n");
}

export function renderPresetsTable(rows) {
  const lines = ["| 预设 | 二进制 | 启动参数 |", "|:---|:---|:---|"];
  for (const row of rows) {
    lines.push(`| \`${row.name}\` | \`${escapeCell(row.bin)}\` | \`${escapeCell(row.args)}\` |`);
  }
  return lines.join("\n");
}

function flagsIn(usage) {
  return [...new Set([...usage.matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]))];
}

/**
 * 命令参考：一张表里给齐「命令、参数、作用、示例」。
 * 命令写法与作用来自 `helpText()`，参数说明来自 scripts/cli-param-notes.mjs，
 * 示例来自 scripts/cli-examples.mjs；任何一边缺了都直接报错，不生成半张表。
 */
export function renderCliTable(cliCommands, helpRows, options = {}) {
  const covered = new Set(helpRows.map((r) => r.usage.split(/\s+/)[0]));
  const missing = cliCommands.filter((c) => !covered.has(c));
  for (const name of missing) {
    if (!CLI_NOTES[name])
      throw new Error(
        `命令「${name}」没有帮助文案：请在 manage.ts 的 helpText() 里加一行，或补 gen-docs-tables.mjs 的 CLI_NOTES`,
      );
  }
  const rows = [];
  const seen = new Set();
  const usedNotes = new Set();
  const push = (usage, desc) => {
    const text = usage.replace(/\$\{WEMIND_ROOT\}/g, "<根目录>");
    if (seen.has(text)) return;
    seen.add(text);
    const cmd = usage.split(/\s+/)[0];
    const notes = flagsIn(usage).map((flag) => {
      const key = PARAM_NOTES[`${cmd} ${flag}`] ? `${cmd} ${flag}` : flag;
      const note = PARAM_NOTES[key];
      if (!note)
        throw new Error(
          `参数「${flag}」（命令 ${cmd}）没有说明：请在 scripts/cli-param-notes.mjs 补一条`,
        );
      usedNotes.add(key);
      return `\`${flag}\`：${note}`;
    });
    const example = CLI_EXAMPLES[usage];
    if (!example) throw new Error(`命令「${usage}」没有示例：请在 scripts/cli-examples.mjs 补一条`);
    rows.push(
      `| \`${escapeCell(text)}\` | ${notes.length ? notes.join("<br>") : "—"} | ${escapeCell(desc.replace(/\$\{WEMIND_ROOT\}/g, "<根目录>"))} | ${escapeCell(example)} |`,
    );
  };
  for (const row of helpRows) if (row.desc) push(row.usage, row.desc);
  for (const name of missing) push(CLI_NOTES[name].usage, CLI_NOTES[name].desc);
  if (options.strict) assertParamNotesCovered(usedNotes);
  return ["| 命令 | 参数 | 作用 | 示例 |", "|:---|:---|:---|:---|", ...rows].join("\n");
}

/** 说明里写了、代码里已经没有这个参数：提醒删掉，防止文档教人用一个不存在的开关。 */
/**
 * 命令分组只用于「全部命令」的折叠清单：只列名字，参数与说明仍在命令参考。
 * 分组必须覆盖 CLI 里所有命令，多一个少一个都会报错，避免清单慢慢过期。
 */
const CLI_GROUPS = [
  ["账号", ["login", "logout", "list", "delete", "label", "set-default", "adopt"]],
  [
    "运行与日志",
    [
      "start",
      "stop",
      "restart",
      "log",
      "autostart",
      "env",
      "version",
      "help",
      "finalize",
      "tui",
      "upgrade",
      "rebuild",
      "update-status",
    ],
  ],
  ["AI 与工作区", ["brain", "agent", "workspace"]],
  ["配置与 MCP", ["config", "mcp", "control-mcp"]],
  ["记忆", ["memory"]],
  ["权限", ["allow", "allowlist", "revoke"]],
  [
    "会话与任务",
    [
      "session",
      "task",
      "task-list",
      "task-status",
      "task-reply",
      "task-resume-all",
      "task-show",
      "task-whoami",
      "task-stop",
      "task-end",
      "task-restore",
      "task-handoff",
      "task-computer-continue",
      "chat",
    ],
  ],
];

export function renderCliIndex(cliCommands, helpRows, options = {}) {
  const names = new Set(cliCommands);
  for (const row of helpRows) names.add(row.usage.trim().split(/\s+/)[0]);
  const grouped = new Set(CLI_GROUPS.flatMap(([, group]) => group));
  const missing = [...names].filter((name) => !grouped.has(name));
  if (options.strict && missing.length > 0) {
    throw new Error(`这些命令没有分组：${missing.join("、")}`);
  }
  for (const [label, group] of CLI_GROUPS) {
    for (const name of group) {
      if (options.strict && !names.has(name)) {
        throw new Error(`命令分组「${label}」里的 ${name} 在 CLI 里不存在，删掉它`);
      }
    }
  }
  const rows = CLI_GROUPS.map(
    ([label, group]) => `| ${label} | ${group.map((name) => `\`${name}\``).join(" ")} |`,
  );
  return ["| 分组 | 命令 |", "| --- | --- |", ...rows].join("\n");
}

export function assertParamNotesCovered(used) {
  for (const key of Object.keys(PARAM_NOTES)) {
    if (key === "<key|label>" || used.has(key)) continue;
    throw new Error(`参数说明「${key}」在 helpText() 里找不到对应参数，删掉这条说明`);
  }
}

export function generateAll() {
  const envVars = collectEnvVars();
  const presets = parsePresetRows(readBuiltinDefinitions(ROOT));
  const manageSource = readText("packages/wechat-daemon/src/cli/manage.ts");
  const cli = collectCliCommands(manageSource);
  const helpRows = collectCliHelp(manageSource);
  const wechat = collectWechatCommands(
    readText("packages/wechat-daemon/src/ipc/chat-command-specs.ts"),
  );
  return {
    "env-vars": renderEnvVarsTable(envVars),
    presets: renderPresetsTable(presets),
    "cli-commands": renderCliTable(cli, helpRows, { strict: true }),
    "wechat-commands": renderWechatTable(wechat, { strict: true }),
    "daemon-files": renderDaemonFileCount(countDaemonSources()),
    "cli-index": renderCliIndex(cli, helpRows, { strict: true }),
  };
}

function blockRegex(id) {
  return new RegExp(`(<!-- BEGIN:auto ${id} -->)[\\s\\S]*?(<!-- END:auto ${id} -->)`);
}

export function replaceBlock(text, id, generated) {
  const re = blockRegex(id);
  if (!re.test(text)) return null;
  return text.replace(re, `$1\n${generated}\n$2`);
}

export function extractBlock(text, id) {
  const m = text.match(blockRegex(id));
  if (!m) return null;
  return m[0]
    .replace(/^<!-- BEGIN:auto [^>]*-->\n?/, "")
    .replace(/\n?<!-- END:auto [^>]*-->$/, "")
    .trim();
}

/**
 * 表格内容比较：oxfmt 0.80 起会把 Markdown 表格单元格补空格对齐，分隔行也按列宽补短横线，
 * 而生成器输出的是紧凑写法。比较前把每行还原成「单元格 trim + 固定 `---` 分隔」的形式，
 * 只比内容、不比填充；单元格里的 `|` 已由 escapeCell 转义成 `\|`，按未转义的竖线切分。
 */
export function normalizeTableBlock(block) {
  return block
    .split("\n")
    .map((line) => {
      if (!line.startsWith("|") || !line.endsWith("|")) return line.trimEnd();
      const cells = line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim())
        .map((cell) => {
          const m = cell.match(/^(:?)-{3,}(:?)$/);
          return m ? `${m[1]}---${m[2]}` : cell;
        });
      return `| ${cells.join(" | ")} |`;
    })
    .join("\n");
}

function main(argv) {
  const check = argv.includes("--check");
  const generated = generateAll();
  const changed = [];
  let failures = 0;

  for (const [id, files] of Object.entries(TARGETS)) {
    for (const file of files) {
      const text = readText(file);
      const next = replaceBlock(text, id, generated[id]);
      if (next === null) {
        console.error(`${file} 缺少标记块 <!-- BEGIN:auto ${id} --> / <!-- END:auto ${id} -->`);
        failures++;
        continue;
      }
      if (check) {
        const actual = extractBlock(text, id);
        if (normalizeTableBlock(actual) !== normalizeTableBlock(generated[id])) {
          console.error(`${file} 的「${id}」表格已过期；运行 npm run docs:tables 重新生成。`);
          failures++;
        }
      } else if (next !== text) {
        writeText(file, next);
        changed.push(file);
        console.log(`已更新 ${file} 的「${id}」表格`);
      }
    }
  }

  // oxfmt 0.80 起会把表格单元格补空格对齐；生成器写的是紧凑写法，写完立即格式化，
  // 否则 `npm run docs:tables` 会留下一个过不了 `format:check` 的文件。
  if (!check && changed.length > 0) {
    const oxfmt = path.join(ROOT, "node_modules", "oxfmt", "bin", "oxfmt");
    const result = spawnSync(process.execPath, [oxfmt, ...changed], { stdio: "inherit" });
    if (result.status !== 0)
      console.error("oxfmt 运行失败：表格已写入，但需要手动运行 npm run format。");
  }

  if (failures > 0) return 1;
  console.log(check ? "docs:tables 通过：表格与文件数都与代码一致。" : "docs:tables 完成。");
  return 0;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
