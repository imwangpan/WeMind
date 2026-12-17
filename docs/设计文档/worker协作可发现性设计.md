# worker 协作可发现性设计

> 最后核对：2026-12-18
>
> 范围：任务摘要落盘、入站协作消息头、任务查询出口、失败提示、协作提示与 `task-whoami`。
>
> 结论：不新增任务关系模型。让任务存一句摘要、协作消息头自带对方身份和回信方式、失败提示补上下一步、再给一条重新确认「我是谁」的入口，就能覆盖「#N 是谁 / 有哪些工具 / 发不出去怎么办」三类卡点。

## 1. 现在是怎么跑的

### 1.1 一条任务的数据面

- 入口：用户微信指令、brain 控制 MCP、外部 MCP、本地 CLI 都走 `dispatchTask()`（`packages/wechat-daemon/src/tasks/task-manager.ts:676`）编号、建任务、启动。
- 首轮 prompt：`composeTaskPrompt()`（`task-manager.ts:584`）拼 `[任务]` + `[协作命令]`（`collabHint()`，`task-manager.ts:566`）+ `[背景]`，交给 worker 进程池。
- 任务表：`Task`（`task-manager.ts:72`）和落盘的 `StoredTask`（`packages/wechat-daemon/src/tasks/task-store.ts:31`）只有 `id/userId/agent/key/status/turns/startedAt/lastOutput/cwd/origin/usage`，**没有任务说明或摘要**。`taskSummary()`（`task-manager.ts:599`）只用于临时文案，不落盘。
- 持久化：`persist()`（`task-manager.ts:232`）逐字段拼 `StoredTask`；`loadTaskStore()` 逐字段校验，缺字段降级。`tasks.json` 只为重启续跑，不做历史归档。

### 1.2 Agent 能看到的协作信息

- 首轮 prompt 的 `[协作命令]`：本任务编号、不能派发、三条 CLI（`task-list` / `task-show` / `task-reply --from`）。只注入一次。
- 控制 MCP：managed worker 由 `workerControlEntry()`（`packages/wechat-daemon/src/agents/managed/mcp-worker.ts`）注入 `wemind_control`，env 带 `WEMIND_CONTROL_ROLE=worker` 和按会话的 `WEMIND_TASK_ID`。工具是 `wemind_task_list` / `wemind_task_status` / `wemind_task_inject`，说明在 `CONTROL_MCP_GUIDE` / `WORKER_CONTROL_MCP_GUIDE`（`packages/wechat-daemon/src/control-mcp/shared/instructions.ts`），`wemind_help` 返回同一份。worker 进程环境**故意不设** `WEMIND_TASK_ID`（`worker-acp.ts:442` 注释：连接会在任务间复用，env 会过期）。
- 查询出口有两份同形的 `taskView()`：`packages/wechat-daemon/src/control-mcp/server/tools.ts:95` 和 `packages/wechat-daemon/src/control-mcp/server/task-api.ts:54`（CLI JSON 走后者）。两份都只回状态、轮次、工作目录、最近结果等，**没有任务说明**。
- 入站协作消息：`injectTask()`（`task-manager.ts:1146`）给消息加头 `[协作消息 <messageId> 来自 #N]`（`task-manager.ts:1216`）；只有 `expectsReply` 时附带 `；需要回复，用 task-reply ...`。
- CLI 目前没有 `task-whoami`；但已有先例 `detectCurrentApplyTask()`（`packages/wechat-daemon/src/cli/apply-tasks.ts:28`）：沿父进程链匹配各账号 `workers.pid.json` 的 busy 记录，能认出当前 CLI 属于哪条任务。

### 1.3 要解决的三幕

1. **收到 `来自 #64`**：不额外查，就知道 #64 大概在做什么、哪个 agent、什么状态。
2. **上下文被压缩或 daemon 重启后要回信**：能用一条命令重新拿到「我是谁、怎么回、有哪些工具」。
3. **消息发不出去**：错误本身告诉下一步怎么做。

非目标：任务关系图谱、任务面板改动、自动解析消息正文里的 `#N`、跨账号查询。

## 2. 改进项总览

| 项                                   | 优先级 | 改数据结构        | 主要位置                                            |
| ------------------------------------ | ------ | ----------------- | --------------------------------------------------- |
| A 任务摘要落盘并进查询出口           | P0     | 是（可选字段）    | `task-store.ts`、`task-manager.ts`、两份 `taskView` |
| B 入站协作消息头带对方身份与回信方式 | P0     | 否（读 A 的摘要） | `injectTask()`                                      |
| C 失败提示补下一步                   | P0     | 否                | `task-api.ts`、`tools.ts`、`task-manager.ts`        |
| D 协作提示与 Guide 对齐、可重取      | P1     | 否                | `collabHint()`、`instructions.ts`、工具 description |
| E `task-whoami`（CLI + MCP）         | P1     | 否                | `cli/manage.ts`、`apply-tasks.ts`、`tools.ts`       |
| F 图谱 / 面板 / 自动解析 / 模板      | 不做   | —                 | 见 §2.6                                             |

## 3. 分项设计

### 3.1 A：任务摘要落盘

- **字段**：`Task.summary?: string`、`StoredTask.summary?: string`。
- **生成**：`dispatchTask()` 建 `Task` 时写 `summary: taskSummary(text, 80)`；只在派发时生成一次，后续 inject 不覆盖（任务身份就是派发时那句话）。`taskSummary()` 已折叠空白，够用。
- **持久化**：`persist()` 写、`loadTaskStore()` 读（字符串、非空才收）。`TASK_STORE_VERSION` 不升：新增可选字段，旧版本读新文件会忽略，新版本读旧文件缺省。
- **查询出口**：两份 `taskView()` 都加 `summary`（缺省不写该键）。CLI `task-show` 人类输出加一行 `摘要：…`（没有就整行省略）。MCP `wemind_task_list` / `wemind_task_status` 的 JSON 自动带上；`renderTaskList()` 的微信表格**不加列**（已确认：先不加摘要，列已多，字段先留着以后要接再说）。
- **边界**：存量任务没有摘要 → 所有展示省略括号部分，不显示「无摘要」；摘要来自任务说明，和 `lastOutput` 一样只留在本机 daemon 数据里。

### 3.2 B：入站协作消息头

现在：

```text
[协作消息 <messageId> 来自 #64]
```

改为（发送方在任务表里且带摘要时）：

```text
[协作消息 <messageId> 来自 #64（修复评审问题 · worker · 运行中）]
```

- 括注三段：摘要（`taskSummary(sender.summary, 32)`）、sender.agent、状态中文标签；发送方不存在或没有摘要时只保留 `#64`，与现在一致。
- **回信指引**：不管是否 `expectsReply`，头部第二行都给最短回法（已确认：只给 CLI 一种，因为 CLI 在 managed 与配置型 worker 上都能用，MCP 工具名放进 collabHint 和 help 就够）：
  - `回信：task-reply <发送方编号> "…" --from <本任务编号> --json`
  - `expectsReply` 时保留「需要回复」字样，文案与现有那句合并且不重复。
- **不做自动解析**：正文里的 `#N` 可能是 PR、issue 或日志编号，自动认作任务会误判；身份信息只在真实协作消息的头上出现。
- **长度**：头只多一行；协作正文再长也不影响。

### 3.3 C：失败提示补下一步

错误码不变，只把 `message` 改成能直接照做的话，三处同口径（`task-api.ts` 的 `failure()`、`tools.ts` 的 `errorResult()`、`task-manager.ts` 的 `fail()`）：

| 场景         | 现有                                                                              | 改为                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 目标不存在   | `没有 #64 号任务。`（MCP）/ `没有 #64 号任务。发「任务列表」看现有编号。`（微信） | `没有 #64 号任务。现有：#1（摘要）、#2（摘要）……`；最多列 5 条，超过写「等 N 条，用 task-list 看全部」；一条都没有写 `当前没有任务。` |
| 正文超长     | `消息正文最多 4000 字。`                                                          | `消息正文 N 字，超过上限 16000。拆成几条依次发，或把长内容写成文件只发路径。`（数字取当前常量）                                       |
| 缺发送方身份 | `worker 发消息缺少任务身份：设置 WEMIND_TASK_ID 或传 from_task_id。`              | 末尾补 `；CLI 用 --from <编号>（不知道编号跑 wemind task-whoami）`                                                                    |

- MCP 的 zod `.max()` 现在会先于 handler 拦下超长输入，报错文案不可控：改成 schema 放宽、handler 用同一个校验函数，或给 `.max()` 传自定义 `message`，二选一并保证与 HTTP API 文案字字相同。
- 微信侧现有「没有 #N 号任务」文案面向用户，保持口语；上表的目标不存在文案以 agent 读的 MCP / JSON CLI 为主，微信回执可继续沿用现有说法（只加现有编号列举，不泄露摘要给不该看的人——同账号登录者本来可见，这里不强制）。

### 3.4 D：协作提示与工具说明对齐

- `collabHint()` 末尾加两行：
  - `已连控制 MCP 时：wemind_task_list / wemind_task_status / wemind_task_inject（from_task_id 填自己编号）；随时调 wemind_help 重看说明。`
  - `忘了编号或命令：wemind task-whoami --json；命令用法看 wemind help。`
- `WORKER_CONTROL_MCP_GUIDE` 增补：
  - 对照：`wemind_task_list` ↔ `wemind task-list --json`、`wemind_task_status` ↔ `wemind task-show <编号> --json`、`wemind_task_inject` ↔ `wemind task-reply <编号> "…" --from <自己> --json`。
  - 一句「收到来自 #N 的协作消息，先 `wemind_task_status` 看摘要再决定怎么办」。
- 各 MCP 工具 description 补一句 CLI 等价名；`wemind_task_inject` 说明「和 CLI 的 `task-reply` 是同一动作」。
- `wemind_help` 本来就是可随时重取的入口，这里只把它写进首轮提示，不改工具本身。

### 3.5 E：`task-whoami`（我现在的编号是什么）

用途：上下文丢了也能重新确定发送方编号，不靠可能过期的进程 env，也不猜。

- **解析顺序**：
  1. 显式 `--task` 或 `WEMIND_TASK_ID`（managed worker 的 MCP 会话里有）。
  2. CLI：`detectCurrentApplyTask(env, account)` 沿父进程链**只查 CLI 所选账号**的 `workers.pid.json`（`cli/apply-tasks.ts:28`，直接复用）。
  3. 都找不到 → `task_id: null`，附一句「用派发消息里的编号；CLI 可加 `--task <编号>` 显式指定」。
- **出口**：
  - CLI `wemind task-whoami [<key\|label>] [--json]`：JSON `{ ok, task_id, account, agent?, summary?, status? }`（能查到任务时带 agent/summary/status）；状态文进中文标签。非法账号显式报错（JSON 稳定错误信封 + 退出码 2），不静默返回 `ok: true`。
  - MCP `wemind_whoami`（已确认：与 CLI 一起上）：返回 `from_task_id`（`ControlToolDeps.fromTaskId`）、`can_dispatch: false`，并附一句当前角色能用来干什么（复用 worker guide 的一句）。配置文件型 worker 复用 MCP 进程、拿不到任务编号时返回 `null`，指引改从首轮任务提示里的「你的任务编号是 #N」读编号（CLI `task-whoami` 仍可查父进程链）。
- **边界**：看的是进程父子关系，不是 cwd；手工在终端跑返回 `null`，不猜。多账号时按 CLI 的账号选择（`key|label`）只查对应账号的 pid 记录，避免拿到 A 账号任务编号却查 B 账号任务。

### 3.6 F：评估后不做的项

| 提议                          | 不做的理由                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 协作关系图谱（谁联系过谁）    | 与既有结论「worker 之间平级、无父子关系」冲突（`worker协作通道与任务指派设计.md`）；而且图谱回答不了「#64 是什么」——根因是摘要没存。 |
| 正文 `#N` 自动解析/超链接     | 代码、日志、PR 里的 `#123` 会误伤；真实协作消息头已给身份，不需要猜正文。                                                            |
| 任务面板 / TUI 展示摘要       | 本期只加数据字段，面板以后接 `summary` 即可；不为一个字段改界面。                                                                    |
| 评审→修复工作流模板           | 是提示词资产，不进代码；需要的话加进使用指南示例，不占机制。                                                                         |
| 精简 MCP `task_list` 双份输出 | 现状返回 markdown + JSON 两份文本，与可发现性无关，且可能影响依赖文本的调用方，单独评估。                                            |

## 4. 兼容性与风险

- **数据结构**：`tasks.json` 每任务多一个可选 `summary`（≤80 字），体积增量可忽略；不升版本、不迁移、可回退（旧代码忽略该字段）。
- **协议**：任务 API 和 MCP 的 `taskView` 只加可选字段；错误码不变，只有 `message` 文案变，需同步现有测试断言。
- **隐私**：摘要来自任务说明，与 `lastOutput` 同级，只经本机 daemon 接口和 agent 上下文出现，本期不进微信推送。
- **用户可见文案**：微信回执（`replyFooter()` / `ackFor()`）不动，避免超出本次范围；改动集中在 worker 读到的文本与错误提示。
- **风险**：`summary` 是说明的前 80 字，说明开头是客套话时摘要质量差——可接受，聊胜于无；不做额外模型调用生成标题。

## 5. 实施顺序与文件

每步可独立提交；A、B 同批上线才有完整效果，其余独立。

1. **A 摘要**：`tasks/task-store.ts`、`tasks/task-manager.ts`、`control-mcp/server/task-api.ts`、`control-mcp/server/tools.ts`、`cli/manage.ts`（task-show 人类输出）、`control-mcp/shared/task-api.ts`（类型）。
2. **B 协作消息头**：`tasks/task-manager.ts`（`injectTask()`）。
3. **C 错误提示**：`control-mcp/server/task-api.ts`、`control-mcp/server/tools.ts`、`tasks/task-manager.ts`。
4. **D 提示对齐**：`tasks/task-manager.ts`（`collabHint()`）、`control-mcp/shared/instructions.ts`、`control-mcp/server/tools.ts`（description）。
5. **E whoami**：`cli/manage.ts`、`cli/subcommands/cli-task-api.ts`（如需 JSON 封装）、`cli/apply-tasks.ts`（复用导出）、`control-mcp/server/tools.ts`（`wemind_whoami`）。

文档同步：新命令进了 CLI 后跑 `npm run docs:tables`，同步 `docs/使用指南/命令参考.md`、函数清单对应章节与 `docs/发布与变更记录/CHANGELOG.md`；本文件登记进 `docs/README.md` 与 `llms.txt`。提交前跑 `npm run verify`。

## 6. 测试与验收

- **单元**：
  - `task-store`：含 `summary` 的新文件往返；旧文件无该字段读成缺省；字段类型不对丢弃。
  - `task-manager`：派发后 `summary` 是说明前 80 字；`injectTask` 消息头（有/无摘要、`expectsReply` 两种、发送方不存在）；不存在编号的提示列出已有编号且最多 5 条；超长文案含当前上限。
  - `task-whoami`：env 命中、父进程链命中、都无返回 `null`。
- **集成 / 手工**：两条任务 A→B（B 读到自己收到的消息头，带 A 的摘要和 agent）；清空上下文/重启后跑 `task-whoami` 拿到编号并成功 `task-reply`；触发三类失败看到新提示。
- **文档守卫**：`npm run verify:docs`（新增命令查 `docs:tables`，新增文档查索引和链接）。
- **验收**：§1.3 三幕各有一条自动化测试或实测记录。

## 7. 已确认口径

1. 摘要落盘 80 字、消息头截 32 字；时机先用着看，嫌短再调。
2. 协作消息头只给 CLI 回信写法；MCP 工具名写进 `collabHint` 和 `wemind_help`。
3. 微信「任务列表」先不加摘要列；`summary` 字段保留，以后要显示直接接。
4. `task-whoami` 同时上 CLI 和 MCP（`wemind_whoami`），复用同一解析。
