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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const TARGETS = {
  "env-vars": ["docs/repowiki/09-配置项与环境变量.md", "docs/使用指南/速查-数据目录与环境变量.md"],
  presets: ["docs/接入方案/接入其它-ACP-Agent.md"],
  "cli-commands": ["docs/使用指南/命令参考.md"],
  "daemon-files": ["docs/repowiki/05-daemon.md"],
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
    usage: 'task "<任务描述>" [--cwd 目录] [--agent <名字>] [<key|label>]',
    desc: "把一条任务交给后台 agent 跑",
  },
  "task-list": { usage: "task-list [<key|label>]", desc: "列出该账号的后台任务" },
  "task-status": {
    usage: "task-status [<key|label>]",
    desc: "任务表；没有 tasks.json 时退回旧的单任务状态文件",
  },
  "task-reply": {
    usage: 'task-reply "#编号 正文" [<key|label>]',
    desc: "给正在等你的任务回一句话",
  },
  "task-resume-all": {
    usage: "task-resume-all [<key|label>]",
    desc: "把所有「待继续」的任务接着跑起来",
  },
  "task-stop": { usage: "task-stop <编号|all> [<key|label>]", desc: "结束一条任务，或全部" },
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
  for (const m of source.matchAll(
    /\bid:\s*"([^"]+)"[\s\S]*?\bzh:\s*"([^"]+)"[\s\S]*?\bbrief:\s*"([^"]+)"/g,
  )) {
    rows.push({ id: m[1], zh: m[2], brief: m[3] });
  }
  return rows;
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

export function renderCliTable(cliCommands, helpRows, wechatCommands) {
  const covered = new Set(helpRows.map((r) => r.usage.split(/\s+/)[0]));
  const missing = cliCommands.filter((c) => !covered.has(c));
  for (const name of missing) {
    if (!CLI_NOTES[name])
      throw new Error(
        `命令「${name}」没有帮助文案：请在 manage.ts 的 helpText() 里加一行，或补 gen-docs-tables.mjs 的 CLI_NOTES`,
      );
  }
  // 同一命令的多条帮助（如 config 的五个子命令）合并成一行，免得表格里重复命令名。
  const grouped = new Map();
  for (const row of helpRows) {
    const name = row.usage.split(/\s+/)[0];
    if (!name || !row.desc) continue;
    const desc = row.desc.replace(/\$\{WEMIND_ROOT\}/g, "<根目录>");
    grouped.set(name, grouped.has(name) ? `${grouped.get(name)}；${desc}` : desc);
  }
  for (const name of missing) {
    const note = CLI_NOTES[name];
    grouped.set(name, note.desc.replace(/\$\{WEMIND_ROOT\}/g, "<根目录>"));
  }
  const lines = [
    "**CLI 子命令**（`wemind <命令>`）",
    "",
    "| 命令 | 做什么 |",
    "|:---|:---|",
    ...[...grouped].map(([name, desc]) => `| \`${name}\` | ${escapeCell(desc)} |`),
    "",
    "**微信指令**",
    "",
    "| 指令 | 说明 |",
    "|:---|:---|",
    ...wechatCommands.map((c) => `| ${escapeCell(c.zh)} | ${escapeCell(c.brief)} |`),
  ];
  return lines.join("\n");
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
    "cli-commands": renderCliTable(cli, helpRows, wechat),
    "daemon-files": renderDaemonFileCount(countDaemonSources()),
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
