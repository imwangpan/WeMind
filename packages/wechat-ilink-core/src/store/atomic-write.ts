import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 原子写：同目录唯一临时文件 → 收紧权限 → rename 覆盖。
 * rename 失败/写入失败会清掉临时文件，不破坏已有文件；POSIX 下在 rename **之前**收紧权限，
 * 避免先按默认 umask 落成 0644 再 chmod 的窗口。Windows 的 chmod 是 no-op。
 */
export function writeFileAtomic(
  filePath: string,
  data: string,
  options: { mode?: number } = {},
): void {
  const mode = options.mode ?? 0o600;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, data, { encoding: "utf-8", mode });
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(tmp, mode);
      } catch {
        /* best-effort */
      }
    }
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best-effort */
    }
    throw e;
  }
}
