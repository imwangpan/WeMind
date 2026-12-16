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

/** 原子写入：临时文件 rename 替换；Windows rename 失败时先把旧文件挪成备份，失败可还原，避免先删旧通知留下空窗/丢内容。 */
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
  fs.writeFileSync(tmp, `${JSON.stringify(notice)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
    try {
      fs.rmSync(`${file}.bak`, { force: true });
    } catch {
      /* ignore */
    }
    return;
  } catch {
    // Windows 目标存在时可能无法直接覆盖：先移旧文件到备份，换入新文件后再删。
  }
  const backup = `${file}.bak`;
  let movedOriginal = false;
  try {
    try {
      fs.rmSync(backup, { force: true });
    } catch {
      /* ignore */
    }
    if (fs.existsSync(file)) {
      fs.renameSync(file, backup);
      movedOriginal = true;
    }
    fs.renameSync(tmp, file);
    if (movedOriginal) fs.rmSync(backup, { force: true });
  } catch (error) {
    if (movedOriginal && !fs.existsSync(file)) {
      try {
        fs.renameSync(backup, file);
      } catch {
        /* 保留备份，不能丢旧通知 */
      }
    }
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
  const claimed = `${file}.${process.pid}.processing`;
  let claimedFrom: string | null = null;
  for (const candidate of [file, `${file}.bak`]) {
    if (!fs.existsSync(candidate)) continue;
    try {
      fs.renameSync(candidate, claimed);
      claimedFrom = candidate;
      break;
    } catch {
      // 竞争失败或文件刚被清理，继续尝试备份候选
    }
  }
  if (!claimedFrom) return null;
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
