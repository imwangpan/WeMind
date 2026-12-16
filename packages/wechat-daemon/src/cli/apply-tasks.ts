import { accountDir, listAccounts } from "@wemind/wechat-ilink-core";

import { inspectTaskStore } from "../tasks/task-store.js";

export type ActiveTaskCheck = {
  /** 仍未结束的任务数：只算 pending/running；waiting 是等用户回复的已完成对话，不阻塞更新。 */
  count: number;
  /** 读任务表失败的信息；非空时更新默认保守阻断（除非显式 --force/--yes）。 */
  errors: string[];
};

export function checkActiveApplyTasks(): ActiveTaskCheck {
  let count = 0;
  const errors: string[] = [];
  for (const account of listAccounts()) {
    const result = inspectTaskStore(accountDir(account.key));
    if (!result.ok) {
      errors.push(`账号 ${account.key}：${result.error}`);
      continue;
    }
    count += result.store.tasks.filter(
      (task) => task.status === "pending" || task.status === "running",
    ).length;
  }
  return { count, errors };
}

export function activeTaskBlockMessage(
  check: ActiveTaskCheck,
  force: boolean,
  flag: string,
): string | null {
  if (force) return null;
  if (check.errors.length) {
    return `无法确认未完成任务：${check.errors.join("；")}。为免打断任务已取消；检查任务表或加 ${flag} 强制执行。`;
  }
  if (check.count > 0) {
    return `还有 ${check.count} 个未完成任务。服务未中断；等任务结束或加 ${flag} 重试。`;
  }
  return null;
}
