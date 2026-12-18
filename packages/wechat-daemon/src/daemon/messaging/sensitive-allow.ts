/**
 * 「允许敏感文件」的临时放行窗口：微信里发一次指令，窗口内大脑回复里的 [附件] 链接可以发 account.json 等
 * 凭证/状态文件；窗口外一律按 `isSensitiveFilePath` 拒绝。
 *
 * 每个 daemon 在 boot 时创建一个实例，并挂在 DaemonContext 上显式传给回合/控制/补发路径：
 * 不写磁盘、不读环境，重启即失效；状态不会跨 daemon 实例或单测串扰。
 * 避免把「这一次」变成常驻开关。放行只跳过敏感名单，其余闸门（本地绝对路径、UNC/NTFS 数据流、
 * 大小上限）照旧生效。
 *
 * 被拦下时会把附件路径记进内存（按用户、TTL 30 分钟、最多 20 条）：用户回复「允许敏感文件」时
 * 先开窗口再补发，因此「先放行再发」和「先拦截再放行」两种顺序都成立。
 */
import type { MediaKind } from "@wemind/wechat-ilink-core";

const DEFAULT_WINDOW_MINUTES = 2;
const MAX_WINDOW_MINUTES = 30;
const PENDING_TTL_MS = 30 * 60_000;
const MAX_PENDING_PER_USER = 20;

export const SENSITIVE_ALLOW_LIMITS = {
  defaultMinutes: DEFAULT_WINDOW_MINUTES,
  maxMinutes: MAX_WINDOW_MINUTES,
} as const;

export type PendingSensitiveAttachment = {
  /** 原始链接里的路径（补发时会重新做完整校验）。 */
  src: string;
  /** `[视频]` 标签指定的类型；没写标签时按扩展名判断。 */
  kind?: MediaKind;
};

type PendingEntry = { item: PendingSensitiveAttachment; at: number };

/** 单个 daemon 实例的敏感文件放行状态：临时窗口 + 按用户分组的待补发附件。 */
export class SensitiveAllowStore {
  private until = 0;
  private readonly pendingByUser = new Map<string, Map<string, PendingEntry>>();

  /** 开一个放行窗口（分钟数夹到 1–30），返回实际截止时间与生效分钟数。 */
  arm(minutes?: number, now = Date.now()): { until: number; minutes: number } {
    const m = Math.min(
      Math.max(Math.floor(minutes ?? DEFAULT_WINDOW_MINUTES), 1),
      MAX_WINDOW_MINUTES,
    );
    this.until = now + m * 60_000;
    return { until: this.until, minutes: m };
  }

  /** 当前是否在放行窗口内。 */
  active(now = Date.now()): boolean {
    return now < this.until;
  }

  /** 距窗口结束还有多少毫秒（未开启/已过期 → 0）。 */
  remainingMs(now = Date.now()): number {
    return Math.max(0, this.until - now);
  }

  private prune(userId: string, now: number): Map<string, PendingEntry> | undefined {
    const m = this.pendingByUser.get(userId);
    if (!m) return undefined;
    for (const [src, entry] of m) if (now - entry.at > PENDING_TTL_MS) m.delete(src);
    if (m.size === 0) this.pendingByUser.delete(userId);
    return m.size ? m : undefined;
  }

  /** 记下被敏感名单拦下的附件（同一路径只留一条）；返回该用户当前待补发数量。 */
  rememberPending(userId: string, items: PendingSensitiveAttachment[], now = Date.now()): number {
    if (items.length === 0) return this.pendingByUser.get(userId)?.size ?? 0;
    const m = this.prune(userId, now) ?? new Map<string, PendingEntry>();
    this.pendingByUser.set(userId, m);
    for (const item of items) {
      // 同一路径重复出现时保留已有的显式类型（后一次没写标签不该把 [文件] 变回按扩展名猜）。
      const merged: PendingSensitiveAttachment = { src: item.src };
      const kind = item.kind ?? m.get(item.src)?.item.kind;
      if (kind) merged.kind = kind;
      m.set(item.src, { item: merged, at: now });
    }
    // 兜底：只留最近的 N 条，避免长期运行时无限累积。
    while (m.size > MAX_PENDING_PER_USER) {
      let oldestSrc: string | undefined;
      let oldestAt = Infinity;
      for (const [src, entry] of m)
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestSrc = src;
        }
      if (!oldestSrc) break;
      m.delete(oldestSrc);
    }
    return m.size;
  }

  /** 取走该用户全部待补发附件（含清空）；过期的直接丢弃。 */
  takePending(userId: string, now = Date.now()): PendingSensitiveAttachment[] {
    const m = this.prune(userId, now);
    if (!m) return [];
    const out = [...m.values()].sort((a, b) => a.at - b.at).map((entry) => entry.item);
    this.pendingByUser.delete(userId);
    return out;
  }

  /** 待补发数量（帮助文案与测试用）。 */
  pendingCount(userId: string, now = Date.now()): number {
    return this.prune(userId, now)?.size ?? 0;
  }
}
