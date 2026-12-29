import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "@wemind/wechat-ilink-core";

import { type Usage, usageOf } from "../shared/usage.js";

/**
 * 任务表写入磁盘（`tasks.json`）：只为「daemon 重启后能续跑」这一件事，不做历史归档
 * （微信聊天记录本身就是每条任务输出的归档，另存历史收益低、维护面大）。
 *
 * 三条设计约束：
 *  - **编号跨重启不归零**：`nextId` 按用户单调递增、只增不减，重启后接着排（否则「任务2」在对话里会指代变化）；
 *  - **不自动恢复**：重启后 `running`/`waiting` 一律标 `interrupted`，只在 `任务列表` 可见；用户回 `#n 继续` 才拉进程续跑
 *    （3 个 agent 一起冷启动既重、也可能正好复现刚崩的原因）；`pending` 从未启动、没有会话可续，重启时直接丢弃；
 *  - **损坏不阻塞启动**：读失败降级为空表（只记日志）——任务表坏了顶多「列表空」，绝不能让 daemon 起不来。
 */

export const TASK_STORE_VERSION = 1;

export type StoredTaskStatus = "pending" | "running" | "waiting" | "interrupted" | "on_computer";

/** 任务来源：brain 主动派发、用户微信指令、外部 MCP、本地 CLI；旧数据按 user 读。 */
export type TaskOrigin = "brain" | "user" | "mcp" | "cli";

export type StoredTask = {
  id: number;
  userId: string;
  agent: string;
  /** 会话键（`task-<id>@<userId>`）：worker-sessions.json 里 `<agent>:<key>` 指向的 sessionId。 */
  key: string;
  status: StoredTaskStatus;
  turns: number;
  startedAt: number;
  lastOutput?: string;
  /** 派发时从任务说明截出的一句话摘要；旧任务没有这个字段。 */
  summary?: string;
  /** 任务工作目录（本地派发可指定；续跑要还原成同一个 cwd）。 */
  cwd?: string;
  /** 任务来源；旧数据缺省按 user。 */
  origin?: TaskOrigin;
  /** 从聊天记录恢复出来的任务：下一条消息用中性「历史恢复」提示，不冒充中断或重启。 */
  restored?: boolean;
  /** 最近一次成功回合结束时 agent 自报的上下文用量（`usage_update`）；旧数据/agent 不报就没有。 */
  usage?: Usage;
  /** 这条任务当前绑定的 agent 会话 ID；转回电脑继续时用来生成 resume 命令。 */
  sessionId?: string;
};

export type TaskStore = {
  version: number;
  tasks: StoredTask[];
  /** 按用户的「下一个编号」：只增，永不复用，跨重启连续。 */
  nextId: Record<string, number>;
};

export function taskStorePath(dir: string = DATA_DIR): string {
  return path.join(dir, "tasks.json");
}

export function emptyTaskStore(): TaskStore {
  return { version: TASK_STORE_VERSION, tasks: [], nextId: {} };
}

/** 读任务表：缺文件/坏 JSON/字段离谱 → 空表（降级，不抛）。 */
export function loadTaskStore(dir: string = DATA_DIR): TaskStore {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(taskStorePath(dir), "utf-8"));
  } catch {
    return emptyTaskStore();
  }
  const j = raw as Record<string, unknown> | null;
  if (!j || typeof j !== "object" || Array.isArray(j)) return emptyTaskStore();
  const tasks: StoredTask[] = [];
  if (Array.isArray(j.tasks)) {
    for (const e of j.tasks as Array<Record<string, unknown>>) {
      const id = Number(e?.id);
      const userId = typeof e?.userId === "string" ? e.userId : "";
      if (!Number.isInteger(id) || id <= 0 || !userId) continue;
      const status: StoredTaskStatus =
        e.status === "pending" ||
        e.status === "running" ||
        e.status === "waiting" ||
        e.status === "on_computer"
          ? e.status
          : "interrupted";
      const t: StoredTask = {
        id,
        userId,
        agent: typeof e.agent === "string" ? e.agent : "",
        key: typeof e.key === "string" ? e.key : `task-${id}@${userId}`,
        status,
        turns: Number(e.turns) || 0,
        startedAt: Number(e.startedAt) || 0,
      };
      if (typeof e.lastOutput === "string") t.lastOutput = e.lastOutput;
      if (e.restored === true) t.restored = true;
      if (typeof e.summary === "string" && e.summary.trim()) t.summary = e.summary;
      if (typeof e.cwd === "string" && e.cwd) t.cwd = e.cwd;
      if (typeof e.sessionId === "string" && e.sessionId) t.sessionId = e.sessionId;
      if (e.origin === "brain" || e.origin === "user" || e.origin === "mcp" || e.origin === "cli")
        t.origin = e.origin;
      // 用量是可选派生字段：形状不对就当没存（列表显示「—」），不能让整张任务表因此丢行。
      const ue = e.usage as { used?: unknown; size?: unknown; at?: unknown } | null | undefined;
      const usage = usageOf(ue?.used, ue?.size, Number(ue?.at) || 0);
      if (usage) t.usage = usage;
      tasks.push(t);
    }
  }
  const nextId: Record<string, number> = {};
  const rawNext = (j.nextId ?? {}) as Record<string, unknown>;
  if (rawNext && typeof rawNext === "object" && !Array.isArray(rawNext)) {
    for (const [k, v] of Object.entries(rawNext)) {
      const n = Number(v);
      if (Number.isInteger(n) && n > 0) nextId[k] = n;
    }
  }
  // 表里的编号也要算进 nextId：手改过/半截文件时不会发号撞车
  for (const t of tasks) nextId[t.userId] = Math.max(nextId[t.userId] ?? 1, t.id + 1);
  return { version: TASK_STORE_VERSION, tasks, nextId };
}

export type TaskStoreInspection = { ok: true; store: TaskStore } | { ok: false; error: string };

/**
 * 更新前检查任务表的严格读取：缺文件视为空表，但存在却读不了/坏 JSON/结构不对必须报错，
 * 不能像 loadTaskStore 那样为保启动而静默降级为空表（否则更新会误判没有未完成任务）。
 */
export function inspectTaskStore(dir: string = DATA_DIR): TaskStoreInspection {
  const file = taskStorePath(dir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, store: emptyTaskStore() };
    }
    return { ok: false, error: `读取任务表失败：${(error as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `任务表 JSON 损坏：${(error as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "任务表结构异常（根节点不是对象）" };
  }
  const root = parsed as Record<string, unknown>;
  if (root.tasks !== undefined && !Array.isArray(root.tasks)) {
    return { ok: false, error: "任务表结构异常（tasks 不是数组）" };
  }
  return { ok: true, store: loadTaskStore(dir) };
}

/** 原子写（临时文件 + rename）：daemon 可能随时被杀，别留半截表。 */
export function saveTaskStore(store: TaskStore, dir: string = DATA_DIR): void {
  const file = taskStorePath(dir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    /* best-effort：任务表写失败不该影响任务本身 */
  }
}

/** 重启后：未完成的任务一律标「已中断」；`pending` 从未启动、没有会话可续，直接丢弃。 */
export function markInterrupted(store: TaskStore): StoredTask[] {
  const hit: StoredTask[] = [];
  const kept: StoredTask[] = [];
  for (const t of store.tasks) {
    // pending 只存在 10 秒窗口内；重启时它既没有 worker 会话，也没有可续的上下文，
    // 标成 interrupted 只会让用户对一条从未开始的任务回「继续」。
    if (t.status === "pending") continue;
    kept.push(t);
    // 只有 running 是「这一轮跑到一半被打断」——才需要「继续」。
    // waiting 是「这一轮已经完整结束」：结果已推给用户、lastOutput 已落盘、连接也早归还了，
    // 进程没了不影响它的事实状态；标成待继续会让「继续」白跑一轮（2026-12-08 真机：#51）。
    if (t.status === "running") {
      t.status = "interrupted";
      hit.push(t);
    }
  }
  store.tasks = kept;
  return hit;
}

/** 发号：按用户单调递增，不复用（返回新编号并推进 nextId）。 */
export function takeNextId(store: TaskStore, userId: string): number {
  const n = store.nextId[userId] ?? 1;
  store.nextId[userId] = n + 1;
  return n;
}

export function upsertTask(store: TaskStore, task: StoredTask): void {
  const i = store.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) store.tasks[i] = task;
  else store.tasks.push(task);
}

export function removeTask(store: TaskStore, id: number): boolean {
  const i = store.tasks.findIndex((t) => t.id === id);
  if (i < 0) return false;
  store.tasks.splice(i, 1);
  return true;
}
