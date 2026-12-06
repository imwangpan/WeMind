/**
 * 命令行入口：`npm run sandbox -- [--script <剧本>]`（等价于 `node --import tsx tools/ilink-sandbox/src/index.ts`）
 *
 * 跑完打印出站消息与 transcript 路径；结果不做断言，交给读时间线的人（或 AI）。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runSandbox } from "./runner.js";
import { loadScript } from "./script.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PACKAGE_DIR, "../..");

interface Args {
  script: string;
  home?: string;
  dataDir?: string;
  allowUnsafeDataDir: boolean;
  brainFrom?: string;
  keep: boolean;
  hard: boolean;
  verbose: boolean;
  openPorts: boolean;
  list: boolean;
}

const HELP = `用法：npm run sandbox -- [选项]

选项：
  <剧本名|list>          位置参数写法：npm run sandbox -- quote（= scripts/quote.json），
                         npm run sandbox -- list（= --list）
  --script <文件|JSON>   剧本路径或内联 JSON（默认 tools/ilink-sandbox/scripts/basic.json）
  --list                 列出 tools/ilink-sandbox/scripts/ 里的预置剧本后退出
  --brain-from <账号key> 从这个真实账号拷 brain.json 给模拟账号
  --home <目录>          WEMIND_HOME（默认 $WEMIND_HOME 或 ~/.wemind）
  --data-dir <目录>      模拟账号目录（默认 <WEMIND_HOME>/sandbox；只接受 <WEMIND_HOME>/sandbox*，
                         别的路径要显式加 --allow-unsafe-data-dir，且目录必须是空的或带沙箱标记）
  --allow-unsafe-data-dir 允许把 --data-dir 指到沙箱区之外（演练台会删这个目录里的数据）
  --reset                兼容旧写法：本来就是默认行为（软重置）
  --keep                 保留上一次运行的会话/任务/工作区（默认每次软重置：
                         清会话/任务/状态/工作区，只留 brain.json）
  --hard                 硬重置：整个模拟账号目录重来
  --verbose              把假服务端与 daemon 的原始输出也打出来
  --no-ports             关掉本地 UI API 与控制 MCP（默认开：Agent 要连控制 MCP，
                         关掉后它的回复里会夹一条「MCP servers need attention」）
  -h, --help             看这段

剧本格式见 tools/ilink-sandbox/README.md。`;

/** 位置参数：`quote` / `quote.json` / 任意路径，都解析到一个剧本文件。 */
function resolveScriptName(name: string): string {
  if (fs.existsSync(name)) return path.resolve(name);
  const file = name.endsWith(".json") ? name : `${name}.json`;
  const inScripts = path.join(PACKAGE_DIR, "scripts", file);
  if (fs.existsSync(inScripts)) return inScripts;
  throw new Error(`找不到剧本 ${name}（预置的用 --list 看，或在 scripts/ 里新建 ${file}）`);
}

function parseArgs(argv: string[]): Args {
  const positional = argv[0] && !argv[0].startsWith("-") ? argv.shift() : undefined;
  const args: Args = {
    script: path.join(PACKAGE_DIR, "scripts/basic.json"),
    keep: false,
    hard: false,
    verbose: false,
    openPorts: true,
    allowUnsafeDataDir: false,
    list: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 后面缺值`);
      return value;
    };
    switch (arg) {
      case "--script":
        args.script = next();
        break;
      case "--home":
        args.home = next();
        break;
      case "--data-dir":
        args.dataDir = next();
        break;
      case "--allow-unsafe-data-dir":
        args.allowUnsafeDataDir = true;
        break;
      case "--brain-from":
        args.brainFrom = next();
        break;
      case "--reset":
        args.keep = false;
        break;
      case "--keep":
        args.keep = true;
        break;
      case "--hard":
        args.hard = true;
        break;
      case "--verbose":
        args.verbose = true;
        break;
      case "--no-ports":
        args.openPorts = false;
        break;
      case "--list":
        args.list = true;
        break;
      case "-h":
      case "--help":
        console.log(HELP);
        process.exit(0);
        break;
      default:
        throw new Error(`认不出的参数 ${arg}（用 --help 看用法）`);
    }
  }
  if (positional) {
    if (positional === "list") args.list = true;
    else args.script = resolveScriptName(positional);
  }
  return args;
}

/** 预置剧本清单：把文件名与剧本里写的 `name` 一起打出来，省得开文件找。 */
function printScripts(): void {
  const dir = path.join(PACKAGE_DIR, "scripts");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  console.log(`预置剧本（${dir}）：`);
  for (const file of files) {
    let name = "";
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8")) as {
        name?: unknown;
      };
      if (typeof parsed.name === "string") name = parsed.name;
    } catch {
      name = "（读不出来）";
    }
    console.log(`  ${file.padEnd(16)} ${name}`);
  }
  console.log("");
  console.log("跑其中一条：npm run sandbox -- <剧本名>（例：npm run sandbox -- quote）");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.list) {
    printScripts();
    return;
  }
  const { script } = loadScript(args.script);
  const report = await runSandbox({
    repoRoot: REPO_ROOT,
    home: args.home,
    dataDir: args.dataDir,
    allowUnsafeDataDir: args.allowUnsafeDataDir,
    brainFrom: args.brainFrom,
    script,
    keep: args.keep,
    hard: args.hard,
    verbose: args.verbose,
    openPorts: args.openPorts,
  });
  console.log("");
  console.log(`剧本：${report.scriptName}`);
  console.log(
    `出站 ${report.outbound.length} 条，被拒 ${report.rejections.length} 次，出站媒体 ${report.mediaOut} 条`,
  );
  for (const [index, text] of report.outbound.entries()) {
    console.log(`  ${index + 1}. ${text.length > 400 ? `${text.slice(0, 400)}…` : text}`);
  }
  if (report.rejections.length > 0) console.log(`被拒原因：${report.rejections.join(", ")}`);
  if (report.mediaOut > 0)
    console.log(
      "出站媒体的解密校验（media-out 事件）见时间线：ciphertextBytes / plaintextBytes / decryptOk",
    );
  if (report.daemonExit) console.log(`注意：daemon 提前退出 ${JSON.stringify(report.daemonExit)}`);
  console.log(`时间线：${report.transcript}`);
  console.log(`状态快照：${path.join(report.runDir, "state.json")}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
