import { getConfig, type AccountData } from "@wemind/wechat-ilink-core";

const TYPING_TICKET_TTL_MS = 24 * 60 * 60 * 1000;
const TYPING_TICKET_RETRY_INITIAL_MS = 2_000;
const TYPING_TICKET_RETRY_MAX_MS = 60 * 60 * 1000;
const TYPING_TICKET_MAX_ENTRIES = 1000;

type TypingTicketEntry = {
  ticket: string;
  nextFetchAt: number;
  retryDelayMs: number;
};

/**
 * typing_ticket 缓存（TTL 内随机刷新，官方同款；失败指数退避到最长 1 小时）。
 * 每个 daemon 在 boot 时创建一个实例，经 DaemonContext 显式传入调用方；不同 daemon 实例不会串票。
 */
export class TypingTicketStore {
  private readonly entries = new Map<string, TypingTicketEntry>();

  private pruneIfNeeded(): void {
    if (this.entries.size <= TYPING_TICKET_MAX_ENTRIES) return;
    // LRU 淘汰：按 nextFetchAt 排序，删除最早的 20%
    const entries = Array.from(this.entries.entries()).sort(
      (a, b) => a[1].nextFetchAt - b[1].nextFetchAt,
    );
    const toRemove = Math.floor(entries.length * 0.2);
    for (let i = 0; i < toRemove; i++) {
      this.entries.delete(entries[i][0]);
    }
  }

  ticket(account: AccountData, to: string, ctx: string | undefined): Promise<string | undefined> {
    const now = Date.now();
    const entry = this.entries.get(to);
    if (entry && now < entry.nextFetchAt) return Promise.resolve(entry.ticket || undefined);
    return getConfig({
      baseUrl: account.baseUrl,
      token: account.botToken,
      ilinkUserId: to,
      contextToken: ctx,
    })
      .then((cfg) => {
        const ticket = cfg.typing_ticket ?? "";
        this.entries.set(to, {
          ticket,
          nextFetchAt: now + Math.random() * TYPING_TICKET_TTL_MS,
          retryDelayMs: TYPING_TICKET_RETRY_INITIAL_MS,
        });
        this.pruneIfNeeded();
        return ticket || undefined;
      })
      .catch(() => {
        const prevDelay = entry?.retryDelayMs ?? TYPING_TICKET_RETRY_INITIAL_MS;
        const nextDelay = Math.min(prevDelay * 2, TYPING_TICKET_RETRY_MAX_MS);
        this.entries.set(to, {
          ticket: entry?.ticket ?? "",
          nextFetchAt: now + nextDelay,
          retryDelayMs: nextDelay,
        });
        this.pruneIfNeeded();
        // 拿不到新票：有旧票先顶着，没有就返回 undefined（本轮不发 typing，不影响主线换）
        return entry?.ticket || undefined;
      });
  }
}
