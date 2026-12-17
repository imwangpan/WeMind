import path from "node:path";
import { accountDir, listAccounts } from "@wemind/wechat-ilink-core";

import { inspectTaskStore } from "../tasks/task-store.js";
import { readPidRecords } from "../shared/process/pid-record.js";
import { ancestorPids } from "../shared/process/process-tree.js";

export type ActiveTaskCheck = {
  /** 仍未结束的任务数：只算 pending/running；waiting 是等用户回复的已完成对话，不阻塞。 */
  count: number;
  /** 读任务表失败的信息；非空时更新默认保守阻断（除非显式 --force/--yes）。 */
  errors: string[];
};

/** 发起更新的任务身份：执行者自己的任务不算“其它未完成任务”，延迟执行时同样排除。 */
export type ApplyTaskIdentity = { account: string; taskId: number };

function positiveTaskId(raw: unknown): number | undefined {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * 找到当前 CLI 进程所属的运行中任务：沿父进程链找到常驻 worker 进程，
 * 再按该账号 `workers.pid.json` 里 busy 记录的 taskId 认定执行者。
 * 找不到（手工运行 CLI / 查询失败）时返回 undefined，只按普通用户处理。
 */
export function detectCurrentApplyTask(
  env: NodeJS.ProcessEnv = process.env,
  accountKey?: string,
): ApplyTaskIdentity | undefined {
  const selectedAccount = accountKey?.trim() || undefined;
  const envTaskId = positiveTaskId(env.WEMIND_TASK_ID);
  const envAccount = env.WECHAT_ACCOUNT?.trim();
  if (
    envTaskId &&
    envAccount &&
    (selectedAccount === undefined || envAccount === selectedAccount)
  ) {
    return { account: envAccount, taskId: envTaskId };
  }

  const ancestors = new Set(ancestorPids());
  if (ancestors.size === 0) return undefined;
  for (const account of listAccounts()) {
    if (selectedAccount !== undefined && account.key !== selectedAccount) continue;
    const records = readPidRecords(path.join(accountDir(account.key), "workers.pid.json"));
    for (const record of records) {
      if (record.state !== "busy" || record.taskId === undefined) continue;
      const taskId = positiveTaskId(record.taskId);
      if (taskId !== undefined && ancestors.has(record.pid)) {
        return { account: account.key, taskId };
      }
    }
  }
  return undefined;
}

export function checkActiveApplyTasks(exclude?: ApplyTaskIdentity): ActiveTaskCheck {
  let count = 0;
  const errors: string[] = [];
  for (const account of listAccounts()) {
    const result = inspectTaskStore(accountDir(account.key));
    if (!result.ok) {
      errors.push(`账号 ${account.key}：${result.error}`);
      continue;
    }
    const isExcluded = (taskId: number): boolean =>
      exclude !== undefined && exclude.account === account.key && exclude.taskId === taskId;
    count += result.store.tasks.filter(
      (task) => (task.status === "pending" || task.status === "running") && !isExcluded(task.id),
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
