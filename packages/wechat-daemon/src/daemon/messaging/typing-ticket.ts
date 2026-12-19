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
  private readonly inFlight = new Map<string, Promise<string | undefined>>();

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

    const pending = this.inFlight.get(to);
    if (pending) return pending;

    const request = this.fetchTicket(account, to, ctx, entry, now);
    this.inFlight.set(to, request);
    const clear = () => {
      if (this.inFlight.get(to) === request) this.inFlight.delete(to);
    };
    request.then(clear, clear);
    return request;
  }

  private async fetchTicket(
    account: AccountData,
    to: string,
    ctx: string | undefined,
    entry: TypingTicketEntry | undefined,
    now: number,
  ): Promise<string | undefined> {
    try {
      const cfg = await getConfig({
        baseUrl: account.baseUrl,
        token: account.botToken,
        ilinkUserId: to,
        contextToken: ctx,
      });
      const ticket = cfg.typing_ticket ?? "";
      // 协议约定缺失/空 typing_ticket 视为获取失败，不能写入成功缓存或重置退避。
      if (!ticket.trim()) return this.recordFailure(to, entry, now);
      if (!this.isCurrentEntry(to, entry)) return this.entries.get(to)?.ticket || undefined;
      this.entries.set(to, {
        ticket,
        nextFetchAt: now + Math.random() * TYPING_TICKET_TTL_MS,
        retryDelayMs: TYPING_TICKET_RETRY_INITIAL_MS,
      });
      this.pruneIfNeeded();
      return ticket;
    } catch {
      return this.recordFailure(to, entry, now);
    }
  }

  private recordFailure(
    to: string,
    entry: TypingTicketEntry | undefined,
    now: number,
  ): string | undefined {
    if (!this.isCurrentEntry(to, entry)) return this.entries.get(to)?.ticket || undefined;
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
  }

  /** 成功/失败写入前校验期间没有其他更新覆盖当前 entry，避免旧请求把新票写回去。 */
  private isCurrentEntry(to: string, entry: TypingTicketEntry | undefined): boolean {
    return this.entries.get(to) === entry;
  }
}
