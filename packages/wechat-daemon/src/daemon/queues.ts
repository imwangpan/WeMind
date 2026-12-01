/**
 * 两条串行队列（大脑消息 / 快车道命令）共用的实现。
 *
 * 关键点：`take()` 在挂起前必须再判一次队列。`push()` 可能刚好发生在“判空”和“设置唤醒器”之间；
 * 不二次检查会丢掉这次唤醒，队列里有消息但 worker 永远睡着。
 */
export class WorkQueue<T> {
  private readonly items: T[] = [];
  private waiter: (() => void) | null = null;

  push(item: T): void {
    this.items.push(item);
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = null;
      waiter();
    }
  }

  async take(): Promise<T> {
    for (;;) {
      const item = this.items.shift();
      if (item !== undefined) return item;

      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        // push 可能发生在“上面判空”与“这里挂起”之间：再判一次，避免丢唤醒。
        if (this.items.length > 0) {
          this.waiter = null;
          resolve();
        }
      });
      // 被唤醒后回到循环顶部取元素；如果被别的消费者抢先取走，就继续等。
    }
  }

  get length(): number {
    return this.items.length;
  }
}
