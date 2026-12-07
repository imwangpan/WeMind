import fs from "node:fs";
import path from "node:path";

/**
 * 「有回合正在跑」的落盘标记。
 *
 * 只在内存里记（`turnState.activeTurn`）不够：daemon 被重启/崩溃时进程直接没了，
 * 用户手里最后一条消息是「继续在后台处理」，却再也不会等到结果。启动时读到这个
 * 标记就说明上次是在回合中途断的，补一条说明，别让用户以为还在后台跑。
 *
 * 写盘失败一律吞掉：标记只是提示，不能反过来影响回合本身。
 */
export type TurnMarker = { from: string; startedAt: string };

const FILE = "turn-in-flight.json";

export function turnMarkerFile(dataDir: string): string {
  return path.join(dataDir, FILE);
}

export function writeTurnMarker(dataDir: string, marker: TurnMarker): void {
  try {
    const file = turnMarkerFile(dataDir);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(marker), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    /* best-effort */
  }
}

export function readTurnMarker(dataDir: string): TurnMarker | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(turnMarkerFile(dataDir), "utf-8"),
    ) as Partial<TurnMarker> | null;
    if (!raw || typeof raw.from !== "string" || !raw.from) return null;
    return { from: raw.from, startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "" };
  } catch {
    return null; // 没文件 / 半截文件 / 权限问题：当没有标记，不做提示
  }
}

export function clearTurnMarker(dataDir: string): void {
  try {
    fs.unlinkSync(turnMarkerFile(dataDir));
  } catch {
    /* 已经不在了 */
  }
}
