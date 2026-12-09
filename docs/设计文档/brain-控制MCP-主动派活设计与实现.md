# brain 主动派活：后台任务与 10 秒拒绝窗设计与实现

> **状态**：已实施（阶段 1–2 + `delegation` 配置 + `mcpDelivery:"config"` + 通知由 brain 最终回复发出，2026-12-01；`instructions --for` 与 Copilot 真机验收未做） ｜ **最后核对**：2026-12-01
>
> **一句话**：brain 判断一件事该交给 worker 后，默认直接创建后台任务，不再先问“要不要派”；创建后把通知文本交给 brain，由 brain 的最终回复告诉用户，并从这条回复发出时留 10 秒“拒绝”窗口。用户拒绝，daemon 取消任务，brain 在当前对话里继续做。
>
> **本文写什么**：目标与核心原则、用户可见流程、消息文案、状态机、实现落点、拒绝窗口规则、brain 恢复执行、digest、配置与兼容、测试、分阶段、待评审项。
>
> **本文不写什么**：逐行代码；控制 MCP 本身的架构见 [`控制MCP-本地控制面设计与实现.md`](控制MCP-本地控制面设计与实现.md)。

---

## 1. 背景与变更

原方案是“brain 提议 + 用户确认 + 确认后才派发”，确认卡附在 brain 最终回复末尾。这个方案安全，但多了一步：用户每次都要回“同意派发”，brain 才能继续。

新的核心原则改为：

> **brain 判断要交给 worker 之后，默认直接派发；只有用户明确拒绝才改由 brain 自己执行。**

也就是说：

- 不再有“待确认提案”这一步。
- 不再有“同意派发”确认卡。
- 派发后由 brain 的最终回复告诉用户“已经交给后台”，并从这条回复发出时给 10 秒反悔窗口。
- 10 秒内用户回「拒绝」，任务取消，brain 接着做。
- 10 秒内用户没拒绝，任务按原计划在后台跑。

这样既保留“用户随时能叫停”的安全感，又不打断对话节奏。

---

## 2. 核心原则

1. **默认后台执行**：brain 认为任务适合 worker，就直接调用 `wemind_task_dispatch`，不先问用户。
2. **每条任务各自有拒绝窗口**：同一用户可以有多个“刚派发、还能拒绝”的任务；从 brain 的最终回复发出时开始计时，各自 10 秒。用户回「拒绝」只取消最后一个 pending，之前的任务窗口不受影响。
3. **拒绝只认 10 秒**：从 brain 的最终回复发出那一刻开始计时；超过 10 秒回「拒绝」不再取消任务。
4. **拒绝后 brain 接手**：不是简单取消就结束；daemon 会触发一次 brain 回合，让 brain 在原对话里继续完成这件事。
5. **用户可见文案短、口语、无内部术语**：不写 `task-manager`、`dispatch`、`worker 池`；用“后台任务”“接着做”。
6. **不额外占太多连发额度**：派发通知只发一条；拒绝回执一条；不额外发“已开始”“倒计时”等消息。

---

## 3. 用户可见流程

```text
用户：帮我整理这 30 篇文档，写完发我
  ↓
brain：判断这是长活 → 调 wemind_task_dispatch
  ↓
daemon：创建任务 #12，先不启动，把通知文本返回给 brain
  ↓
brain → 用户（最终回复）：
  「整理这 30 篇文档」已交给后台任务 #12 执行，不耽误咱们继续聊。
  10 秒内回复「拒绝」我就自己接着做。
  ↓
最终回复发出 → daemon 开始计 10 秒拒绝窗
  ↓
用户：拒绝
  ↓
daemon：取消 #12，回「好，已取消后台任务 #12，我接着做。」
  ↓
daemon 触发 brain 回合：请继续完成刚才交给后台的那件事
  ↓
brain 在当前对话里继续执行并回复
```

如果用户没拒绝：

```text
10 秒到
  ↓
daemon：任务 #12 真正启动 worker
  ↓
用户继续和 brain 聊别的；#12 的结果按任务推送规则发回
```

### 3.1 消息文案

**派发通知（最终建议）**：

```text
「整理这 30 篇文档」已交给后台任务 #12 执行，不耽误咱们继续聊。10 秒内回复「拒绝」我就自己接着做。
```

说明：

- 开头用「任务摘要」让用户知道派的是什么，摘要截断到 40 字以内。
- 用“后台任务”而不是“worker”，普通用户不需要知道内部角色。
- 明确“不耽误咱们继续聊”，把“不阻塞对话”的价值说清楚。
- “10 秒内回复「拒绝」”是唯一需要用户记住的动作；不加“同意”“确认”。
- 一句话说完，不拆成多条，省连发额度。

**拒绝回执**：

```text
好，已取消后台任务 #12，我接着做。
```

**超过 10 秒才回「拒绝」**：

```text
#12 已经开始跑了；要停的话回「结束任务 #12」。
```

**派发失败**：

```text
后台任务没派出去：<原因>。我接着做。
```

**取消失败（极少见）**：

```text
#12 没取消掉：<原因>。你先回「结束任务 #12」试试。
```

文案约束：

- 不使用“兜底”“落盘”“口径”“收掉”“拉起”等内部词。
- 不出现 `worker`、`dispatch`、`proposal`、`task-manager`。
- 任务摘要中的换行压成空格；超过 40 字用 `…`。
- 失败原因只给人能看懂的一句话，不贴堆栈。

---

## 4. 状态机

### 4.1 任务状态

在现有 `running` / `waiting` / `interrupted` 之外，新增一个短暂状态：

| 状态          | 含义                                      | 用户看到         |
| ------------- | ----------------------------------------- | ---------------- |
| `pending`     | 已创建，还在 10 秒拒绝窗内，worker 未启动 | 待开始（可拒绝） |
| `running`     | worker 已启动                             | 运行中           |
| `waiting`     | worker 在等用户回复                       | 等你回复         |
| `interrupted` | daemon 重启后待继续                       | 待继续           |

`pending` 只存在最多 10 秒；拒绝或窗口结束都会离开该状态。

### 4.2 时序

```text
brain 调 wemind_task_dispatch
  → task-manager 创建 Task（status=pending, origin=brain）
  → 注册 PendingDelegation { taskId, instruction, agent, cwd, deadline, text }
  → 返回工具结果（带 MUST_SEND_VERBATIM 标记的文本，含 #N 与拒绝规则）
  → brain 把标记下方那段作为最终回复发出
  → daemon 在最终回复发出后 armAfterReply()，开始 10 秒窗

10 秒内收到「拒绝」
  → 清 timer
  → stopTask（worker 尚未启动，只删记录）
  → 清 PendingDelegation
  → 发拒绝回执
  → 触发 brain 继续回合

10 秒到
  → 清 PendingDelegation
  → Task.status = running
  → 启动 runTask
  → 不发额外消息
```

### 4.3 并发规则

> 已知限制：如果 brain 回合还没结束就收到「拒绝」，当前回合无法从 ACP 侧取消，仍可能产出提到已取消 #N 的回复；synthetic 回合会再接手。彻底解决需要 ACP `session/cancel` 支持。

- 同一用户允许同时有多个 `PendingDelegation`。
- brain 在 10 秒内又派了第二个任务：
  - 两条都保持 pending，各自从最终回复发出时开始计时；
  - 用户回「拒绝」只取消最后一个 pending，前一条仍按自己的窗口运行。
- 用户回「拒绝」时没有 `PendingDelegation`：
  - 不拦截，按普通消息交给 brain；
  - brain 可以自己理解“用户可能是在拒绝上一件事”。
- 用户回「拒绝」时任务已经启动：
  - 不取消，回“已经开始跑了；要停回「结束任务 #N」”。
- `结束任务 #N` 在 `pending` 状态也有效：等同取消，不再触发 brain 继续（用户已明确结束）。

---

## 5. 实现落点

### 5.0 交接给 worker 的内容

**worker 看不到 brain 的对话。** 当前 `dispatchTask(to, instruction)` 只把 `instruction` 交给 worker；worker 在 `worker-acp.ts` 里新建/恢复自己的任务会话，prompt 里只有任务说明和一条“你在后台任务里运行”的系统提示，不会自动带 brain 的聊天记录、当前打开的文件或上一轮讨论。

因此 brain 派活时必须自己整理一份**自包含 brief**，至少包含：

```text
[目标] 要做什么
[背景] 为什么要做、用户的原话/约束
[已知信息] 相关文件绝对路径、接口、数据、已试过的方案
[验收] 什么算完成、输出给谁
```

设计上给 `wemind_task_dispatch` 增加一个可选的 `context` 字段，和 `instruction` 分开：

```ts
wemind_task_dispatch({
  instruction: string, // 目标 + 步骤 + 验收，≤4000 字
  context?: string,    // 背景 + 文件 + 约束，≤4000 字
  agent?: string,
  cwd?: string,
})
```

worker 收到的 prompt 是：

```text
[任务]
{instruction}

[背景]
{context}
```

没有 `context` 时只发 `instruction`。**不自动把 brain 的完整聊天记录塞给 worker**：一是 worker 不需要、会浪费上下文；二是聊天记录里可能有用户不想让任务 Agent 看到的其它内容。brain 只传“这件事需要知道的”。

工具 description 和 `CONTROL_MCP_GUIDE` 都要明确写：

> The worker cannot see this conversation. Put the goal, constraints, relevant absolute paths, and acceptance criteria into `instruction` / `context`; do not say “as we discussed above”.

### 5.1 任务创建

`packages/wechat-daemon/src/tasks/task-manager.ts`：

```ts
type TaskOrigin = "brain" | "user" | "mcp";

interface DispatchOptions {
  cwd?: string;
  agentKey?: string;
  ackId?: string;
  images?: string[];
  context?: string; // 可选：交给 worker 的背景/文件/约束
  origin?: TaskOrigin;
  graceMs?: number; // >0 时先进入 pending，不立即 runTask
  onTaskId?: (id: number) => void;
}
```

- `dispatchTask()` 创建 Task 后，如果 `graceMs > 0`：
  - `status = "pending"`；
  - 不立即 `void runTask()`，把启动函数交给 `PendingDelegation`；
  - 返回 `#N` 回执时带 `pending` 语义。
- 新增 `beginTask(id)`（或 `startHeldTask(id)`）：窗口结束后把状态改为 `running` 并启动。
- 新增 `cancelPendingTask(id)`：窗口内取消，删除记录，不触发 worker。
- `stopTask()` 在 `pending` 状态下走取消路径，不尝试 drop 连接（还没有连接）。
- `StoredTask` 增加 `origin?: TaskOrigin`；旧数据读取时默认 `"user"`。

### 5.2 拒绝窗口管理

新增 `packages/wechat-daemon/src/daemon/task-delegation.ts`：

```ts
interface PendingDelegation {
  userId: string;
  taskId: number;
  instruction: string;
  context?: string;
  agent?: string;
  cwd?: string;
  timer: NodeJS.Timeout;
  createdAt: number;
}

class TaskDelegation {
  dispatch(owner, instruction, opts): Promise<DispatchResult>;
  rejectLatest(owner): Promise<RejectResult>;
  cancelForTask(owner, taskId): Promise<boolean>;
  getPending(owner): PendingDelegation | undefined;
}
```

职责：

- 创建任务 + 打开窗口 + 发通知 + 返回 `#N`。
- 窗口到期后启动任务。
- 处理「拒绝」：取消、回执、触发 brain 继续。
- 处理 `结束任务 #N` 对 pending 任务的取消。
- 同一用户单窗口；新派发时先 `commit` 上一个。

`TaskDelegation` 需要两个外部依赖：

- `dispatchTask` / `beginTask` / `cancelPendingTask`（任务层）
- `notify(owner, text)`（发送层，复用 `sendReplyMedia`）
- `resumeBrain(owner, instruction)`（brain 层，触发继续回合）

### 5.3 工具层

`packages/wechat-daemon/src/control-mcp/server/tools.ts` 的 `wemind_task_dispatch`：

- 参数为 `instruction` / `context?` / `agent?` / `cwd?`；`instruction` 和 `context` 各限 4000 字。
- 当调用发生在活跃 brain 回合中：
  - 走 `TaskDelegation.dispatch(...)` 创建 pending，返回带 `MUST_SEND_VERBATIM` 标记的文本（含 #N 与拒绝规则）；
  - daemon 不直接发通知；brain 把标记下方那段作为最终回复发出后，daemon 调 `armAfterReply()` 开始 10 秒窗。
- 当调用来自 brain 空闲时的外部 MCP：
  - 走普通 `dispatchTask`，立即启动，不开拒绝窗（外部 Agent 自己负责交互）。
- 工具 description 更新：
  - “在 brain 回合中调用时，任务会先进入 10 秒可拒绝窗口；用户拒绝后 brain 继续执行。”
- 工具 description 要明确“worker 看不到当前对话，请把背景、文件、验收写进 `instruction` / `context`”。
- 不新增 `wemind_task_propose`；原方案放弃。

### 5.4 微信快车道

`packages/wechat-daemon/src/ipc/chat-command-specs.ts` 或 `daemon/loops/fast-lane.ts` 的快车道判断：

- 在收件人模式之前识别精确文本「拒绝」；可选接受「别派了」「你来做」作为别名，统一按「拒绝」处理。
- 去掉首尾标点/空格后再匹配，例如「拒绝。」「拒绝！」都算；只做整句匹配，不做子串匹配。
- 有 `PendingDelegation` → 执行拒绝流程。
- 没有 → 不拦截，按普通消息处理。
- 「拒绝」不写入任务、不设置收件人、不触发普通 brain 回合（拒绝流程自己会触发继续回合）。

### 5.5 brain 继续

拒绝成功后：

```ts
await askBrain(owner, {
  text: `用户拒绝了后台执行（任务 #${id} 已取消，worker 还没启动，没有产生副作用）。请你在当前对话里直接完成，不要从头重做已经想好的部分。原任务摘要：${summary}`,
  synthetic: true,
});
```

- `summary` 取原 `instruction` 前 200 字，避免 brain 忘记派的是哪件事。
- 任务还在 `pending`，worker 没启动，所以没有文件/接口副作用需要核对；brain 直接继续即可。
- 复用原 brain 会话，保留上下文。
- 这条 synthetic prompt 不显示成用户消息；brain 的回复正常发给用户。
- 如果 brain 正忙，排队到当前回合结束（`withBrainOp` 的串行语义）。
- 如果 brain 启动失败，回退给用户一句：“我这边没接上，你再说一遍要做什么。”

### 5.6 注入与 digest

brain 自动注入 `wemind_control` 的方案不变：

- `activeMcpServers()` 追加 stdio 条目：`process.execPath + cli.js + control-mcp proxy`。
- `direct` 只影响本次 ACP 会话；`managed` 仅 `mcpDelivery === "acp"`。
- `mcpDelivery === "config"` v1 不支持，记 WARN。
- `WEMIND_CONTROL_BRAIN=0` 关闭注入。

**提示词不能让工具出现。** ACP 的 `mcpServers` 是在 `session/new` / `session/load` 时传给 Agent 的，不是运行时按需加载；在提示词里写“wemind 有这些能力”不会让 `wemind_task_dispatch` 自动出现。真正为零配置的做法是：daemon 在创建 brain 会话时自动注入一个轻量 `wemind_control` server，提示词只负责告诉 brain“什么时候用”。

不建议让 brain 通过 shell 调 `wemind task ...` 来“按需加载”：那要求 Agent 有 shell 权限、能解析输出、能处理 Windows `.cmd`，还会绕过控制 MCP 的结构化参数与审计；只在没有 MCP 能力的 Agent 上作为最后退路。

如果以后想减少工具曝光，可以注入一个只暴露 `wemind_help` + `wemind_task_dispatch` 的“精简 server”；但工具列表仍然要预先加载，不存在“提示词触发后再加载”的标准机制。

digest 仍然每轮注入：

```text
[后台任务]
#12 待开始（8 秒内可拒绝）  claude
#7 运行中  claude  已 12m
#6 等你回复  codex  3h
```

- 最多 3 条，总长 ≤500 字。
- 优先显示 `pending`（有拒绝窗）→ `waiting` → `running` → `interrupted`。
- 只给 brain 看，不发给用户。

### 5.7 说明书

`CONTROL_MCP_GUIDE` 增加 brain 段：

```text
If you are the brain:
- When a request is long-running, call wemind_task_dispatch directly. Do not ask for confirmation first.
- The daemon will send the user a short notice and keep a 10-second reject window.
- If the user rejects, the daemon cancels the task and prompts you to continue in this conversation.
- Do not call wemind_task_dispatch for small talk or work you can finish in a few seconds.
```

`wemind control-mcp instructions --for brain|external` 作为后续增强；v1 先保证 `instructions` + `wemind_help` 里有这段。

---

## 6. 配置与兼容

### 6.1 配置

`wechat-settings.json` 增加：

```json
{
  "delegation": "auto"
}
```

- `auto`：默认；brain 可直接派发，10 秒拒绝窗。
- `off`：brain 不自动派发；`wemind_task_dispatch` 在 brain 回合返回“当前关闭自动派发，请自己执行”。作用是给用户一个全局开关：不想让 brain 开后台任务时（排障、控成本、或这件事就想让 brain 自己做），不用每次在对话里说“这次你自己做”。它只影响 brain 的自动派发，不影响外部 MCP 直接派发，也不关闭控制 MCP 本身。
- `confirm`：不纳入 v1；如果以后需要“先问再派”，再恢复提案模式。

外部 MCP（brain 空闲时）不受 `delegation` 影响，仍可直接派发。

建议 v1 保留 `auto|off` 两档：`off` 实现成本低，是排障和用户控制的逃生口；默认 `auto` 不变。

### 6.2 兼容

- `tasks.json` 的 `origin` 字段可选；旧任务按 `user` 读。
- `pending` 状态只存在于运行时；daemon 重启时，未到期的 pending 任务**直接丢弃**（它从未启动、没有 worker 会话，也没有可续的 instruction；标成 `interrupted` 只会让用户对一条不存在的工作回 `#n 继续`）。
- 旧 brain 会话没有注入 `wemind_control` 时，用户发一次「新会话」；不强制重建。
- `WEMIND_CONTROL_AUTH=0`、`WEMIND_CONTROL_MCP=0` 的行为不变。
- 10 秒窗口用常量 `DELEGATION_REJECT_WINDOW_MS = 10_000`；测试可用假定时器，不新增用户可调环境变量。

---

## 7. 测试与验收

### 7.1 单元/集成

- `task-manager.test.ts`：`graceMs` 创建 `pending`、不立即跑、到期启动、窗口内取消。
- `task-delegation.test.ts`：
  - 派发只创建 pending、返回 `#N` 和 `MUST_SEND_VERBATIM` 标记下方那段，不直接发通知；
  - 最终回复发出后 `armAfterReply()` 才启动计时；
  - 10 秒内拒绝 → 取消 + 回执 + 触发 brain；
  - 超过 10 秒拒绝 → 不取消，回“已开始”；
  - 新派发覆盖旧窗口（旧任务立即启动）；
  - 没有 pending 时「拒绝」不拦截；
  - `结束任务 #N` 取消 pending。
- `tools.test.ts`：brain 回合中 `wemind_task_dispatch` 返回 `pending`；外部空闲调用立即 `running`。
- `index.test.ts`：派发通知只发一次；拒绝回执；拒绝后 synthetic brain prompt。
- `task-table.test.ts`：`pending` 图标/文案。
- `config.test.ts`：`delegation: auto|off` 默认与非法值。
- 注入矩阵：direct / managed+acp / managed+config / 已有同名 / `WEMIND_CONTROL_BRAIN=0`。
- `npm run verify`。

### 7.2 手工验收

1. brain 收到一个 1 分钟以上的任务，直接派发，用户收到通知。
2. 10 秒内回「拒绝」：任务消失，brain 接着做，回复正常。
3. 10 秒内不回：任务启动，brain 继续聊别的。
4. 10 秒后回「拒绝」：提示已开始，不取消。
5. 连续派两个任务：第一个立即开始，第二个可拒绝。
6. 任务表显示 `pending` / `running` / `waiting` 正确。
7. 微信连发额度：派发通知 + brain 回复不超过预期。

---

## 8. 分阶段

### 阶段 1：任务层与拒绝窗

- `TaskStatus` 加 `pending`；`dispatchTask` 支持 `graceMs` / `origin`。
- `TaskDelegation` + 通知 + 拒绝回执。
- 快车道「拒绝」。
- 任务表 `pending`。

### 阶段 2：brain 接入

- brain 自动注入 `wemind_control`。
- brain 回合中 dispatch 走拒绝窗。
- 拒绝后 synthetic brain prompt。
- digest + `CONTROL_MCP_GUIDE` brain 段。

### 阶段 3：配置与增强

- `delegation: auto|off`。
- `instructions --for brain|external`。
- 真机 Claude Desktop / Cursor 验收。

---

## 9. 评审结论（2026-11-30）

1. **10 秒窗口：确定 10 秒。** 微信消息延迟通常 1–3 秒，10 秒足够用户看见通知并回「拒绝」；再长会让后台任务迟迟不启动。
2. **通知用词：确定「后台任务」。** 用户可见文案不写“worker”；“后台任务”更像用户语言，也不暴露内部角色。
3. **拒绝后的 synthetic prompt：带原 instruction 摘要。** 任务还在 `pending`，worker 没启动、没有副作用；prompt 里带前 200 字摘要，并明确“不要从头重做已经想好的部分”，避免 brain 忘记派的是哪件事。
4. **`delegation` 的作用：** `auto` 允许 brain 自动派发；`off` 关闭 brain 自动派发，让 brain 自己执行，但外部 MCP 仍可派发。保留 `auto|off`，默认 `auto`。
5. **pending 重启：直接丢弃。** 它从未启动、没有会话可续；保留记录会让用户对一条空任务回 `#n 继续`。编号已发出去，不回收。

另外确认：

- **上下文交接：** worker 看不到 brain 对话，brain 必须写自包含 brief；`wemind_task_dispatch` 增加可选 `context`，但不自动传完整聊天记录。
- **工具加载：** 不靠提示词按需加载；ACP 会话创建时由 daemon 自动注入 `wemind_control`，提示词只负责“什么时候用”。

---

## 10. 关键决策记录

| 决策               | 选择                                  | 理由                                                      |
| ------------------ | ------------------------------------- | --------------------------------------------------------- |
| 默认派发还是先确认 | 默认直接派发                          | 用户明确要求不阻塞对话；确认步骤太重                      |
| 反悔机制           | 10 秒「拒绝」窗口                     | 给用户一个低成本叫停入口，不打断流程                      |
| 拒绝后谁做         | brain 接着做                          | 用户拒绝的是“后台执行”，不是“这件事不做了”                |
| 通知方式           | brain 的最终回复                      | 避免 daemon 通知和 brain 最终回复各发一条；只保留一个出口 |
| 提案工具           | 不新增 `task_propose`                 | 默认直派后不再需要提案                                    |
| 多任务             | 单窗口，新派发提交旧的                | “拒绝”无歧义，避免用户不知道在拒绝哪一个                  |
| 外部 MCP           | 立即派发，无拒绝窗                    | 外部 Agent 自己负责交互；10 秒窗只服务 brain 对话         |
| 上下文交接         | brain 写自包含 brief + 可选 `context` | worker 看不到对话；不自动传完整聊天记录                   |
| brain 工具加载     | 会话创建时自动注入                    | ACP 没有标准的“提示词触发按需加载”；提示词不能变出工具    |
| 拒绝词             | 「拒绝」为主，允许口语别名            | 两个字最快、语义准；别名降低生硬感                        |

---

## 11. 实现记录（2026-11-30）

- 任务层：`task-store.ts` 的 `pending`/`origin`，`task-manager.ts` 的 `dispatchTask({ graceMs, origin, context })`、`beginTask()` / `cancelPendingTask()` / `taskDigest()` / `composeTaskPrompt()`。
- 拒绝窗：`daemon/task-delegation.ts` 的 `TaskDelegation`；快车道 `isDelegationReject()` 在收件人模式之前处理。
- brain 接入：`agents/managed/mcp-brain.ts` 的 `controlBrainServer()` / `withControlBrain()`；`acp-brain.ts` 的 `BRAIN_SYSTEM_HINT` 加派活规则。
- 真机修正：worker 结果头部固定为 `🤖【任务 #N】` 并另起一行，避免 worker 正文的 Markdown `#` 被误认成任务编号；pi worker 的 `## Skills` / `## Extensions` 前缀由 `stripWorkerContextEcho()` 剥掉。
- 通知收敛（2026-12-01）：daemon 不再在派发时发通知；`TaskDelegation.dispatch()` 只建 pending 并返回 `MUST_SEND_VERBATIM` 标记下方那段，brain 的最终回复是唯一出口；最终回复发出后 `armAfterReply()` 才启动 10 秒窗。这样不需要 `isDelegationAckOnly()` / `stripDelegationAck()` 这类事后抑制。
- 控制 MCP：`wemind_task_dispatch` 增加 `context`，brain 回合内走 `TaskDelegation`，`delegation: off` 时拒绝 brain 派发。
- 配置：`wechat-settings.json` 的 `delegation: "auto"|"off"`；`wemind config delegation [auto|off]`。
- 测试：`task-manager.test.ts`、`task-delegation.test.ts`、`task-store.test.ts`、`task-table.test.ts`、`daemon-routing.test.ts`、`control-mcp/server/server.test.ts`、`agents/managed/mcp-brain-control.test.ts`、`cli-config.test.ts`、`wechat-settings.test.ts`。
- 未做：`instructions --for brain|external`；Copilot 真机验收。
