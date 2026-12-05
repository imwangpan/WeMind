/**
 * 命令行入口：`node --import tsx tools/ilink-sandbox/src/index.ts --script <剧本>`
 *
 * 跑完打印出站消息与 transcript 路径；结果不做断言，交给读时间线的人（或 AI）。
 */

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
  brainFrom?: string;
  reset: boolean;
  hard: boolean;
  verbose: boolean;
  openPorts: boolean;
}

const HELP = `用法：node --import tsx tools/ilink-sandbox/src/index.ts [选项]

选项：
  --script <文件|JSON>   剧本（默认 tools/ilink-sandbox/scripts/basic.json）
  --brain-from <账号key> 从这个真实账号拷 brain.json 给模拟账号
  --home <目录>          WEMIND_HOME（默认 $WEMIND_HOME 或 ~/.wemind）
  --data-dir <目录>      模拟账号目录（默认 <WEMIND_HOME>/sandbox）
  --reset                软重置：清会话/任务/状态/工作区，保留 brain.json
  --hard                 硬重置：整个模拟账号目录重来
  --verbose              把假服务端与 daemon 的原始输出也打出来
  --no-ports             关掉本地 UI API 与控制 MCP（默认开：Agent 要连控制 MCP，
                         关掉后它的回复里会夹一条「MCP servers need attention」）
  -h, --help             看这段

剧本格式见 tools/ilink-sandbox/README.md。`;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    script: path.join(PACKAGE_DIR, "scripts/basic.json"),
    reset: false,
    hard: false,
    verbose: false,
    openPorts: true,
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
      case "--brain-from":
        args.brainFrom = next();
        break;
      case "--reset":
        args.reset = true;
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
      case "-h":
      case "--help":
        console.log(HELP);
        process.exit(0);
        break;
      default:
        throw new Error(`认不出的参数 ${arg}（用 --help 看用法）`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { script } = loadScript(args.script);
  const report = await runSandbox({
    repoRoot: REPO_ROOT,
    home: args.home,
    dataDir: args.dataDir,
    brainFrom: args.brainFrom,
    script,
    reset: args.reset,
    hard: args.hard,
    verbose: args.verbose,
    openPorts: args.openPorts,
  });
  console.log("");
  console.log(`剧本：${report.scriptName}`);
  console.log(`出站 ${report.outbound.length} 条，被拒 ${report.rejections.length} 次`);
  for (const [index, text] of report.outbound.entries()) {
    console.log(`  ${index + 1}. ${text.length > 400 ? `${text.slice(0, 400)}…` : text}`);
  }
  if (report.rejections.length > 0) console.log(`被拒原因：${report.rejections.join(", ")}`);
  if (report.daemonExit) console.log(`注意：daemon 提前退出 ${JSON.stringify(report.daemonExit)}`);
  console.log(`时间线：${report.transcript}`);
  console.log(`状态快照：${path.join(report.runDir, "state.json")}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
