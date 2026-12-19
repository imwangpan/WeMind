import type { TurnHandle } from "./contracts.js";

export type ActiveTurnEntry = {
  key: string;
  handle: TurnHandle;
  startedAt: number;
};

/**
 * 活动回合注册表：外部（steer、停止指令、任务控制）按稳定 key 找到当前回合，
 * 不依赖 daemon-context 里的固定字段，也不让内核反向依赖任务/大脑模块。
 */
export class ActiveTurnRegistry {
  private readonly entries = new Map<string, ActiveTurnEntry>();

  register(key: string, handle: TurnHandle): () => void {
    this.entries.set(key, { key, handle, startedAt: Date.now() });
    return () => {
      if (this.entries.get(key)?.handle === handle) this.entries.delete(key);
    };
  }

  get(key: string): TurnHandle | undefined {
    return this.entries.get(key)?.handle;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  stop(key: string, reason?: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    entry.handle.stop(reason);
    return true;
  }

  stopAll(reason?: string): void {
    for (const entry of this.entries.values()) entry.handle.stop(reason);
  }

  clear(): void {
    this.entries.clear();
  }
}

export const defaultActiveTurns = new ActiveTurnRegistry();
