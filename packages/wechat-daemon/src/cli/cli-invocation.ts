import path from "node:path";
import { resolveCliEntryPath } from "../shared/cli-entry.js";

/**
 * 把「当前 CLI 该怎么被调用」拼成一段前缀，供指南/提示里回显示例命令。
 *
 * 为什么不在文案里写死 `wemind`：源码运行（`node packages/wechat-daemon/dist/cli.js …`）与
 * 没在 PATH 上的临时安装都很常见。写死 `wemind` 时，新手 Agent 照抄第一条就失败——
 * 而我们正是要它从第一条开始就能跑通。
 *
 * 判断依据：npm 全局安装后 bin shim 实际执行的是 `node_modules/wemind/dist/cli.js`，
 * 所以路径里出现 `node_modules` 就当作 `wemind` 已在 PATH；其余 `.js/.mjs/.cjs` 回显成 `node "<绝对路径>"`。
 * 非脚本（pkg 单文件可执行、自定义 wrapper）回显成带引号的绝对路径。
 */
export function cliCommand(argv1: string = process.argv[1] ?? ""): string {
  if (!argv1) return "wemind";
  const abs = path.resolve(resolveCliEntryPath(argv1));
  if (!/\.(?:js|mjs|cjs)$/i.test(abs)) return quote(abs);
  if (/(^|[\\/])node_modules[\\/]/i.test(abs)) return "wemind";
  return `node ${quote(abs)}`;
}

/** Windows 的 cmd 与 PowerShell 都认双引号；只在需要时加，保持示例干净。 */
function quote(p: string): string {
  return /\s/.test(p) ? `"${p}"` : p;
}
