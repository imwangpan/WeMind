# 待办：worker / brain 的任务指派与消息通道

> **状态**：待做（2026-12-06 记录，先设计后实施）｜ **适用范围**：控制 MCP、任务系统、CLI、任务收件箱
> **触发原因**：后续需要让 brain 与 worker 都能知道如何给其它 worker 指派任务或发消息；当前 brain 已有控制 MCP，但 worker 默认没有这组工具，CLI 也缺少稳定的 JSON 输出。
> **当前结论**：同意 **daemon 中转**。新增 MCP 工具与稳定 JSON CLI，但不在 worker 之间建立绕过 daemon 的直连通道。

---

## 1. 目标

- brain 能列出、查看、派发、给已有任务发消息，并按现有规则结束任务。
- worker 至少能查看同一账号下的任务、给已有任务发消息；是否允许 worker 派发新任务作为单独权限，默认关闭。
- MCP 与 CLI 都能完成同一组动作，共用 daemon 内部的任务服务，不产生两套状态机。
- Agent 不需要读源码或猜 CLI 参数：工具描述和 `--json` 错误码就能说明怎么用、失败在哪里。
- 所有写操作仍由 daemon 串行处理，继续遵守现有的等待、排队、恢复、停止和审计语义。

## 2. 现状

- brain 的 ACP 会话会注入 `wemind_control`，已有 `wemind_task_list` / `wemind_task_status` / `wemind_task_dispatch` / `wemind_task_inject` / `wemind_task_stop` 等工具；注入与权限说明见 [`docs/repowiki/07-远程任务-Worker.md`](../repowiki/07-远程任务-Worker.md) 与 [`docs/发布与变更记录/CHANGELOG.md`](../发布与变更记录/CHANGELOG.md)。
- worker 当前默认只执行任务，不开放派 worker；同样见 CHANGELOG 的“worker 仍只执行，不开放派 worker”。这不是工具坏了，而是现有权限边界。
- CLI 的 `task-reply` 会写 `task-inbox/`，由 daemon 的 `task-inbox-runner.ts` 调 `injectTask()`；MCP 的 `wemind_task_inject` 则直接调用同一个 `injectTask()`，不经过 inbox 文件。
- daemon 的任务状态机已经区分 `waiting`、`running`、`interrupted`：等待用户回复的任务立即投递，运行中的任务排队到当前回合之后，中断的任务恢复运行。
- 现有 CLI 主要面向人阅读（表格、中文回执），还没有一套稳定的 `--json` 契约供 Agent 解析。

## 3. 设计原则

1. **daemon 是唯一 broker**：任务状态、队列、进程池、停止与审计都在 daemon 进程里；MCP 和 CLI 都只调用 daemon，不直接写 `tasks.json`、`task-state.json` 或 worker 的 ACP stdin。
2. **不做 worker 到 worker 的原始直连**：不暴露任意 socket、stdin 注入或跨进程 RPC；避免绕过并发、排队、权限、审计和生命周期管理。
3. **能力分档**：brain 保留完整控制面；worker 默认只有“查看 + 给已有任务发消息”，派发新任务是显式开启的扩展权限。
4. **同账号隔离**：所有任务查询与消息都必须限定在当前账号与 owner，拒绝跨账号访问；消息不能携带任意 `cwd`、agent、命令或权限覆盖。
5. **同一服务层**：MCP 工具与 CLI 的 `--json` 都调用同一组内部函数，不在两边各写一套参数校验和状态判断。
6. **消息是控制面，不传大产物**：大文件、报告、截图通过工作区路径或附件传递；任务消息只传指令、状态和简短结果。

## 4. MCP 工具面

建议沿用现有命名，避免另造一套：

| 工具                   | brain | worker                   | 作用                                                           |
| ---------------------- | ----- | ------------------------ | -------------------------------------------------------------- |
| `wemind_task_list`     | 可用  | 可用（同账号）           | 列出任务摘要与状态                                             |
| `wemind_task_status`   | 可用  | 可用（同账号）           | 查看单条任务的轮次、状态、最近输出                             |
| `wemind_task_inject`   | 可用  | 可用（同账号、已有任务） | 给任务发消息；waiting 立即投递，running 排队，interrupted 恢复 |
| `wemind_task_dispatch` | 可用  | 默认关闭，可显式开启     | 新建 worker 任务；worker 开启时必须有深度与数量限制            |
| `wemind_task_stop`     | 可用  | 默认关闭                 | 结束指定任务；worker 是否需要该权限另行确认                    |

补充要求：

- 工具描述直接写清三种状态的行为、返回值和错误，不要求 Agent 先读 CLI 文档。
- worker 工具注入需要单独的开关，不复用 `WEMIND_CONTROL_BRAIN` 的语义；开关名称与默认值待定，但默认必须是“只读 + inject、不 dispatch”。
- `managed` 模式可自动注入；`direct` 模式仍遵守“不自动写真实配置”，由用户显式安装或由 WeMind 下发 ACP MCP 项。
- 工具返回值保留结构化字段，不能只返回一段人类可读文字；错误至少包含 `code`、`message`、`retryable` 和可选的 `taskId`。

## 5. 稳定 JSON CLI

CLI 是 MCP 不可用时的正式备用入口，不是“给人看的表格加一个 `--json`”那么简单。建议建立独立契约：

```text
wemind task-list --json
wemind task-show <编号> --json
wemind task-reply <编号> --json
wemind task "正文" --json
wemind task-stop <编号|全部> --json
```

命名可在实施时按最终命令表调整；关键是同一动作只能有一个稳定入口。`--json` 模式必须满足：

- stdout 只输出 JSON，日志、进度和错误诊断写 stderr；不能混入 emoji、表格或“已发送”之类的人类回执。
- 成功使用统一信封，例如：

  ```json
  { "schemaVersion": 1, "ok": true, "data": { "taskId": 51, "status": "running" } }
  ```

- 失败也使用统一信封，例如：

  ```json
  {
    "schemaVersion": 1,
    "ok": false,
    "error": { "code": "task_not_found", "message": "没有 #99 号任务", "retryable": false }
  }
  ```

- 退出码区分成功、业务拒绝和运行失败；不能只靠中文文本判断。
- 稳定字段至少包括 `taskId`、`owner`、`agent`、`status`、`turns`、`startedAt`、`lastOutput`；数组接口返回 `tasks`，批量停止返回 `taskIds` 与逐条结果。
- CLI 与 MCP 共用同一套任务服务；CLI 的文件收件箱只负责把命令送到 daemon，不复制业务判断。

## 6. 调用链

### MCP 路径

```text
Agent -> wemind_control (HTTP/stdio) -> daemon 进程
      -> task service (list/status/dispatch/inject/stop)
      -> worker pool -> ACP prompt
```

这条路径不经过 `task-inbox/`，由 daemon 直接调用 `injectTask()` / `dispatchTask()`；返回值是结构化结果。

### CLI 路径

```text
Agent -> wemind task-reply --json
      -> 原子写 task-inbox/*.json
      -> daemon 扫描 -> task-inbox-runner -> 同一个 task service
      -> task-out/*.json -> CLI 输出 JSON
```

文件桥只解决“CLI 进程不能直接持有 daemon 内存态”的问题；任务状态仍只由 daemon 修改。

## 7. 权限、限流与审计

- **账号/owner 校验**：查询与消息都必须验证任务属于当前账号和当前 owner；跨账号直接拒绝并返回稳定错误码。
- **worker 派发限制**：默认禁止；开启后至少限制单任务最大派生深度、每轮最大派生数、每分钟消息数，并在任务记录里保存 `originTaskId` / `delegationDepth`，防止 A 派 B、B 又派 A 的循环。
- **消息限制**：限制单条消息长度、频率和总积压量；超过上限返回可重试或不可重试的明确错误。
- **幂等**：MCP/CLI 都支持请求 id 或幂等键，避免重试导致同一条消息重复投递。
- **审计**：记录谁在什么时候给哪条任务发了什么类型的指令、成功/失败原因；日志不打印完整敏感正文。
- **不开放任意执行面**：消息里不允许携带 `bin`、`args`、`shell`、权限覆盖或跨账号目标。
- **大产物**：消息只传路径或简短摘要；文件通过现有工作区/附件通道传递。

## 8. 验收标准

1. brain 与 worker 都能在工具列表里看到各自允许的 MCP 工具，并能完成 list/status/inject。
2. `waiting` 任务收到 inject 后立即投递；`running` 任务按顺序排队；`interrupted` 任务恢复；三种行为都有集成测试。
3. worker 默认调用 `wemind_task_dispatch` 被拒绝；显式开启权限后才可用，并触发深度/数量限制测试。
4. `--json` 成功与失败信封稳定，stdout 不含人类文案，错误码与退出码可被脚本判断。
5. 同账号任务可操作，跨账号任务被拒绝；消息长度、频率、幂等与审计边界都有负向测试。
6. 现有 `task-reply`、微信任务指令、brain 的 10 秒 pending 拒绝窗和控制 MCP 行为不回归。
7. 文档同步：控制 MCP 设计、远程任务 Worker、CLI 命令参考、功能清单和相关测试说明。

## 9. 待拍板

- worker 是否允许派发新任务：建议默认关闭，先开放“查看 + inject”，观察实际协作需求后再开 dispatch。
- worker 派发是否复用 brain 的 10 秒 pending 拒绝窗；worker 不是当前对话的最终回复者，通知出口需要单独设计。
- 新工具是否沿用 `wemind_task_inject` / `wemind_task_dispatch` 名称，还是拆成更窄的 worker 专用工具。
- worker 控制 MCP 的开关名、默认值和 `direct` / `managed` 下的注入方式。
- `task-show` 是新增命令，还是扩展现有 `task-status` 的 `--id` 参数；确定后只保留一个入口。

## 10. 相关文档

- [控制 MCP：本地控制面设计与实现](../设计文档/控制MCP-本地控制面设计与实现.md)
- [brain 通过控制 MCP 主动派活设计与实现](../设计文档/brain-控制MCP-主动派活设计与实现.md)
- [远程任务（Worker）human-in-the-loop 设计与实现](<../设计文档/远程任务（Worker）human-in-the-loop 设计与实现.md>)
- [本地双入口：命令派发与查看回复](../机制与协议说明/本地双入口-命令派发与查看回复.md)
- [07 远程任务 Worker](../repowiki/07-远程任务-Worker.md)
- [接入控制 MCP](../接入方案/接入-控制-MCP.md)
