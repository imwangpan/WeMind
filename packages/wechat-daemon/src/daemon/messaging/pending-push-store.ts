import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PENDING_PUSH_MAX_TRIES, PendingPushes, type PendingPush } from "./pending-push.js";

/**
 * 挂起队列的落盘形态：`{ version: 1, users: { [userId]: [{ text, tries }] } }`。
 * 与 `tasks.json` 一样**只为重启后补发**，读失败一律当空队列（宁可丢，也不能挡住 daemon 起来）。
 */
type PendingPushFile = { version: 1; users: Record<string, PendingPush[]> };

const FILE_NAME = "pending-pushes.json";

/**
 * 把挂起队列绑到一个目录上：启动时读回来，之后每次变化都写盘。
 *
 * 为什么需要：队列原先只在内存里，daemon 重启一次就没了（2026-12-10 真机 #54 的任务结果就这样丢了一条），
 * 用户看到「等你回复」却永远等不到那条结果。现在重启后开机即写回内存，等下一条消息带来的新 token 补发。
 */
export class PendingPushStore extends PendingPushes {
  private readonly dir: string;

  constructor(dir: string, limit?: number) {
    super(limit);
    this.dir = dir;
  }

  private get file(): string {
    return join(this.dir, FILE_NAME);
  }

  /** 从磁盘读回来（没有文件、文件坏了都当空队列）；返回读入的条数。 */
  load(): number {
    try {
      if (!existsSync(this.file)) return 0;
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<PendingPushFile>;
      let n = 0;
      for (const [to, list] of Object.entries(raw.users ?? {})) {
        for (const item of list ?? []) {
          if (typeof item?.text !== "string") continue;
          const tries = Number(item.tries);
          const tid = Number(item.turnId);
          super.push(
            to,
            item.text,
            Number.isFinite(tries) ? tries : 0,
            Number.isFinite(tid) ? tid : undefined,
          );
          n += 1;
        }
      }
      return n;
    } catch {
      return 0;
    }
  }

  /** 把内存里的队列写回磁盘（先写临时文件再 rename，半截文件不会把下次启动带崩）。 */
  save(): void {
    const users: Record<string, PendingPush[]> = {};
    for (const to of this.users()) {
      const list = this.peek(to).filter((p) => p.tries < PENDING_PUSH_MAX_TRIES);
      if (list.length) users[to] = list;
    }
    const body: PendingPushFile = { version: 1, users };
    // 临时文件名带 pid：`restart --detach` 的 30 秒窗口里旧进程可能还没死，两边同时 save 不会互相覆盖中间文件
    // （`packages/wechat-ilink-core/src/store/account.ts` 已经是这个写法）。
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(body), "utf8");
      renameSync(tmp, this.file);
    } catch (e) {
      // 落盘失败不影响发送（内存队列照旧有效），但不能完全无声：调用方以为已落盘过。
      console.warn(`pending-pushes save failed (${this.file}): ${String(e)}`);
    }
  }

  /** 队列变了：写盘后返回条数（兼作 push 的返回值）。 */
  pushAndSave(to: string, text: string, tries = 0, turnId?: number): number {
    const n = this.push(to, text, tries, turnId);
    this.save();
    return n;
  }

  /** 取走并写盘（补发成功后调用）。 */
  takeAndSave(to: string, max: number = Number.POSITIVE_INFINITY): PendingPush[] {
    const out = this.take(to, max);
    if (out.length) this.save();
    return out;
  }
}
