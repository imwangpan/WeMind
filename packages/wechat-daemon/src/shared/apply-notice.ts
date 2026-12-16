import fs from "node:fs";
import path from "node:path";

/** 更新结果通知：CLI 编排器写进账号目录，daemon 运行时轮询取走并发送。 */
export const APPLY_NOTICE_FILE = "apply-notice.json";

export type ApplyNotice = {
  id: string;
  text: string;
  to?: string;
  createdAt: number;
  attempts?: number;
};

export function applyNoticePath(dir: string): string {
  return path.join(dir, APPLY_NOTICE_FILE);
}

/** 原子写入。同账号由 apply 锁串行，覆盖旧通知前先移走，避免 Windows rename 覆盖失败。 */
export function writeApplyNotice(
  dir: string,
  text: string,
  id: string,
  to?: string,
  attempts = 0,
): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = applyNoticePath(dir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const notice: ApplyNotice = {
    id,
    text,
    ...(to ? { to } : {}),
    createdAt: Date.now(),
    ...(attempts > 0 ? { attempts } : {}),
  };
  fs.writeFileSync(tmp, `${JSON.stringify(notice)}\n`, "utf8");
  try {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/** 把待发通知原子认领成 processing 文件；daemon 启动/轮询时调用。 */
export function claimApplyNotice(dir: string): ApplyNotice | null {
  const file = applyNoticePath(dir);
  if (!fs.existsSync(file)) return null;
  const claimed = `${file}.${process.pid}.processing`;
  try {
    fs.renameSync(file, claimed);
  } catch {
    return null; // 可能已被自己上一轮取走，或文件刚被清理
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(claimed, "utf8")) as Partial<ApplyNotice>;
    if (typeof parsed.text !== "string" || !parsed.text.trim()) return null;
    return {
      id: typeof parsed.id === "string" ? parsed.id : "",
      text: parsed.text,
      ...(typeof parsed.to === "string" && parsed.to ? { to: parsed.to } : {}),
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
      ...(typeof parsed.attempts === "number" && parsed.attempts > 0
        ? { attempts: parsed.attempts }
        : {}),
    };
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(claimed, { force: true });
    } catch {
      /* ignore */
    }
  }
}
