import path from "node:path";

/**
 * 把当前 CLI 入口统一成可执行文件路径。
 *
 * 用 tsx 从源码运行（`src/cli.ts`）时，脱离当前进程的启动器（wrapper、计划任务、PM2、systemd）
 * 不会带上 `--import tsx`，必须改用同包已构建的 `dist/cli.js`；其余路径保持原样。
 */
export function resolveCliEntryPath(argv1: string | undefined): string {
  if (!argv1) return "";
  if (!/\.(?:[cm]?ts|tsx)$/i.test(argv1)) return argv1;
  const resolved = path.resolve(argv1);
  return path.resolve(path.dirname(resolved), "..", "dist", "cli.js");
}
