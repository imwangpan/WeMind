# worker 协作通道与任务指派设计

> 最后核对：2026-12-09
>
> 范围：控制 MCP、任务 API、`wemind task-*` CLI、worker 控制 MCP 注入。
>
> 结论：保留 daemon 作为唯一 broker；worker 可以查看任务、给已有任务发消息，不能派发或结束任务；Agent 优先走控制 MCP，没有 MCP 时走直连 daemon 的 JSON CLI。不建立 worker 到 worker 的直连通道。

## 1. 问题与结论

### 1.1 现状

- brain 已有 `wemind_control`，可以列出、查看、派发、注入和结束任务。
- worker 默认没有控制 MCP。此前 worker 只能通过 CLI 写 `task-inbox/` 文件，由 daemon 每秒扫描一次；这条链路能用，但不是给 Agent 的稳定接口，延迟也不可控。
- 现有 CLI 主要给人看，输出是中文表格/回执，没有统一的 JSON 信封、错误码和退出码。
- worker 的连接会在多条任务之间复用。把任务编号写进 worker 进程环境变量，会在复用后过期，不能作为长期身份来源。

### 1.2 结论

1. **daemon 是唯一任务创建者**。worker 不派发子任务，不建立父子任务树；所有新任务仍由用户、brain 或外部控制面创建。
2. **worker 之间平级**。worker 可以给同账号下任意已有任务发消息，但不能给自己发，也不能结束别人。
3. **MCP 与 CLI 共用 daemon 的任务服务**。MCP 直接调用 daemon 内的 `injectTask()` 等函数；JSON CLI 调用 daemon 本地 HTTP `/api/tasks`。不再为 Agent 新增文件桥主路径。
4. **不建立 worker 直连**。不暴露 worker ACP stdin、socket 或任意 RPC；否则会绕过队列、进程池、权限和审计。
5. **低延迟优先**：有控制 MCP 时走 MCP；没有 MCP 时走 `node dist/cli.js task-... --json` 直连 daemon HTTP。文件收件箱只保留给旧 CLI/人类命令的兼容路径。

## 2. 角色与权限

### 2.1 角色来源

| 角色       | 来源                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `brain`    | brain 的 ACP 会话注入 `wemind_control`，proxy 带 `--source brain`    |
| `worker`   | worker 进程设置 `WEMIND_CONTROL_ROLE=worker`；MCP/CLI 都按 worker 认 |
| `external` | 外部 MCP 客户端或未声明角色的本地调用                                |

`WEMIND_CONTROL_ROLE` 优先于存量配置里的 `--source`。这是为了防止 worker 继承 brain 的 MCP 条目后拿到派发权限。

### 2.2 权限矩阵

| 能力             | brain | worker | external |
| ---------------- | ----- | ------ | -------- |
| 列出/查看任务    | 是    | 是     | 是       |
| 给已有任务发消息 | 是    | 是     | 是       |
| 派发新任务       | 是    | 否     | 是       |
| 结束任务         | 是    | 否     | 是       |

worker 的“是”只代表同账号、同 owner 范围内的任务；跨账号返回 `task_not_found`，不泄露存在性。

### 2.3 身份

- ACP 会话注入的控制 MCP 条目，env 里带当前任务的 `WEMIND_TASK_ID`。
- 配置文件型 worker 的 MCP 进程可能被多条任务复用，不能可靠依赖进程 env；调用 `wemind_task_inject` 时用 `from_task_id` 显式传当前任务编号。
- CLI 用 `--from <任务编号>` 显式声明发送方；同时发送 `x-wemind-task-id` 和 `x-wemind-source: worker`。
- v1 只做防误用，不做强隔离。同一 OS 用户仍可伪造本地 HTTP 请求；强隔离需要独立用户/容器或任务级凭据，本期不做。

## 3. 低延迟通道

### 3.1 方案比较

| 方案                         | 典型延迟                                  | 优点                                  | 缺点                                                 |
| ---------------------------- | ----------------------------------------- | ------------------------------------- | ---------------------------------------------------- |
| MCP 直连 daemon HTTP         | 本地 HTTP 1 次往返，毫秒级                | 工具原生、无额外进程、Agent 最省事    | 依赖 Agent 支持 MCP；配置型 Agent 可能要 stdio proxy |
| JSON CLI 直连 daemon HTTP    | Node 启动约几十到一百多毫秒 + HTTP 毫秒级 | 任何 Agent 都能跑；输出稳定、可脚本化 | 每次起一个 Node 进程；参数要严格                     |
| 控制 MCP stdio proxy         | 多一个 proxy 进程和管道，仍是毫秒级       | 适配只支持 stdio MCP 的客户端         | 多一层生命周期；配置和 token 更容易漂                |
| `task-inbox/` 文件桥         | 最多约 1 秒扫描间隔 + 文件读写            | 实现简单，旧客户端兼容                | 延迟不可控；失败要轮询文件；不适合 Agent 主路径      |
| worker 到 worker 直连 socket | 最低                                      | 理论上最快                            | 绕过 daemon 的队列/池/权限/审计；实现和运维都复杂    |

### 3.2 取舍

- **首选 MCP**：有 `wemind_control` 的 worker 直接用 `wemind_task_list` / `wemind_task_status` / `wemind_task_inject`。
- **兜底 JSON CLI**：没有 MCP 的 worker 用 `wemind task-list --json`、`wemind task-show <id> --json`、`wemind task-reply <id> "..." --from <id> --json`。
- **不使用文件桥做主路径**：`task-inbox/` 仍服务旧 CLI 和人类命令，但 Agent 协作不再依赖它。
- **不做直连**：低延迟的收益不足以抵消绕过 daemon 的代价；daemon 本地 HTTP 已经足够快。

## 4. 任务模型

### 4.1 平级任务

任务没有 `parentTaskId`、`rootTaskId`、`delegationDepth`。worker 之间是平级关系：

- worker A 给 worker B 发消息，只是向 B 的任务队列投递一条带来源的消息；
- B 的最终输出仍按现有任务规则决定是否通知用户；
- A 不会自动收到 B 的结果，需要时用 `task-show` 查询，或在发消息时要求 B 显式回复。

这样避免了父子任务树、结果回传、父任务结束后降级推送等一整套状态机；任务创建入口也只剩 daemon。

### 4.2 任务编号

- 编号按 owner 单调递增，跨重启不归零。
- `task-list` 列出同 owner 的任务摘要。
- `task-show <id>` 查看单条任务的状态、轮次、工作目录、排队消息数和最近结果。
- `task-status` 保留为账号级/旧状态兜底，不替代 `task-show`。

## 5. 消息语义

### 5.1 投递结果

`wemind_task_inject` / `task-reply` 返回的是**投递回执**，不是目标任务的执行结果：

```json
{
  "taskId": 51,
  "messageId": "uuid",
  "delivery": "immediate | queued | resumed",
  "expectsReply": false
}
```

- `immediate`：目标正在等回复，消息直接进入它的当前回合。
- `queued`：目标正在跑，消息排在当前回合之后。
- `resumed`：目标已中断，消息把它拉起来续跑。

### 5.2 是否让发送方知道结果

默认不自动回传。原因：

- worker 之间平级，没有“父任务”可承载结果；
- 自动回传会形成第二条消息链，容易互相唤醒、重复通知；
- 任务最终输出仍要遵守现有用户通知规则，不能因为一次协作多推一条微信。

需要结果时有两种方式：

1. 发送方稍后 `task-show <id> --json` 查看 `lastOutput` / 状态；
2. 发送时带 `expects_reply: true`（MCP）或 CLI 的 `--expects-reply`，目标 worker 在合适的时候用 `task-reply <发送方编号> "结果" --from <自己的编号> --json` 显式回复。

`expectsReply` 只是提示，不是强制协议；目标 worker 仍要自己判断是否值得回复、回复多长。

### 5.3 用户可见性

- worker 发出的协作消息不再额外给用户推“已记下给 #N 的补充”。
- 目标任务的最终输出仍按现有任务通知规则可见；如果目标只是被要求做内部协作，发送方应在消息里写清楚“不要给用户发最终汇报”或“只回消息”。
- 不新增“静默任务”开关；v1 先用消息正文约束，避免把通知策略做成隐式行为。

## 6. 控制 MCP

### 6.1 工具面

| 工具                   | brain | worker | 说明                                |
| ---------------------- | ----- | ------ | ----------------------------------- |
| `wemind_help`          | 是    | 是     | 使用说明；worker 版本会说明权限边界 |
| `wemind_daemon_status` | 是    | 是     | daemon 版本、pid、owner、任务计数   |
| `wemind_task_list`     | 是    | 是     | 任务摘要                            |
| `wemind_task_status`   | 是    | 是     | 单条任务                            |
| `wemind_task_inject`   | 是    | 是     | 给已有任务发消息                    |
| `wemind_task_dispatch` | 是    | 否     | 派发新任务；worker 不可见           |
| `wemind_task_stop`     | 是    | 否     | 结束任务；worker 不可见             |

worker 的 `wemind_task_inject` 增加两个参数：

- `expects_reply`：是否希望目标显式回复；
- `from_task_id`：配置文件型 worker 在拿不到 `WEMIND_TASK_ID` 时显式传自己的编号。

如果 ACP 注入的 `WEMIND_TASK_ID` 与 `from_task_id` 不一致，直接拒绝。

### 6.2 返回值

任务工具同时返回：

- `content`：给人/Agent 读的中文文本；
- `structuredContent`：`{ schemaVersion: 1, ok, data | error }`。

当前 MCP SDK 版本没有 `outputSchema` 字段，本期以 `structuredContent` 为准；后续 SDK 支持后再补 schema。

## 7. daemon 任务 API

### 7.1 端点

`POST /api/tasks`，与 `/mcp` 共用 control runtime 的 host、端口和 Bearer token。

请求头：

```text
Authorization: Bearer <runtime.token>
x-wemind-source: brain | worker        # 可选；external 不传
x-wemind-task-id: <number>             # worker 可选
```

请求体：

```json
{ "action": "list", "status": "running", "limit": 50 }
{ "action": "show", "taskId": 51 }
{ "action": "reply", "taskId": 51, "text": "看一下这个", "requestId": "r-1" }
{ "action": "dispatch", "instruction": "写一份报告", "cwd": "D:/work" }
{ "action": "stop", "taskId": 51 }
{ "action": "stop", "taskIds": [51, 52] }
```

`reply` 的 `fromTaskId` 由请求头或 body 提供；worker 角色下以 header 为准，body 不一致直接拒绝。

### 7.2 错误码

| code                       | 含义                                   |
| -------------------------- | -------------------------------------- |
| `invalid_argument`         | 参数不合法                             |
| `task_not_found`           | 同账号下找不到任务                     |
| `task_forbidden`           | 角色不允许（worker 派发/结束）         |
| `worker_identity_required` | worker 发消息但没带任务身份            |
| `self_message_forbidden`   | worker 给自己发消息                    |
| `queue_full` / `pool_full` | 预留：当前任务队列/进程池满            |
| `daemon_unavailable`       | runtime 文件不存在、进程退出、连接失败 |
| `daemon_too_old`           | 旧 daemon 没有 `/api/tasks`            |
| `request_conflict`         | 同一 requestId 的请求体不一致          |
| `internal_error`           | daemon 内部异常                        |

### 7.3 幂等

`requestId` 可选。daemon 在内存里保留 10 分钟，同一个 `(owner, source, fromTaskId, requestId)` 且请求体一致时返回第一次的成功结果；同一 key 但请求体不同返回 `request_conflict`。失败不缓存。daemon 重启后缓存丢失，这是 v1 的已知边界。

## 8. JSON CLI 契约

### 8.1 命令面

```text
wemind task-list [key|label] [--limit N] --json
wemind task-show <id> [key|label] [--full] --json
wemind task-reply <id> "正文" [key|label] --from <id> [--expects-reply] --json
wemind task "任务说明" [key|label] --json
wemind task-stop [<id>|all|<id列表>] [key|label] --json
```

`task-reply` 必须显式给任务编号；省略编号时不会再猜“唯一那条”。`task` 的 JSON 模式仍可带全局 `--cwd` / `--agent`，但 worker 身份调用会被 daemon 拒绝。`task-list` 默认返回最新 50 条，`--limit` 只能缩小范围；`task-show --full` 返回完整的 `lastOutput`（默认截断 2000 字）。人类模式同样支持这两个开关。

`task-stop` 的 JSON 模式支持单条、`all` 和 `1,3` / `2-5`；与微信同一条编号解析。

### 8.2 成功信封

```json
{
  "schemaVersion": 1,
  "ok": true,
  "data": {},
  "meta": {
    "requestId": "r-1",
    "daemonPid": 1234,
    "generatedAt": 1760000000000,
    "source": "daemon"
  }
}
```

### 8.3 失败信封

CLI 自己产生的参数错误也输出 JSON，不把异常抛到上层打日志：

```json
{
  "schemaVersion": 1,
  "ok": false,
  "error": {
    "code": "invalid_argument",
    "message": "任务编号必须是正整数：x",
    "retryable": false
  },
  "meta": { "generatedAt": 1760000000000, "source": "cli" }
}
```

### 8.4 退出码

| 退出码 | 含义                                         |
| ------ | -------------------------------------------- |
| 0      | 成功                                         |
| 1      | 业务失败（任务不存在、角色不允许、队列满等） |
| 2      | 参数错误                                     |
| 3      | daemon 不可用或太旧                          |
| 4      | 内部错误/响应无法解析                        |

stdout 只放 JSON；错误日志走 stderr。这样 Agent 可以直接 `JSON.parse(stdout)`。

## 9. cwd 策略

- brain / 用户 / external 派发任务时继续支持 `cwd`：必须是绝对路径、存在、是目录、不能是 UNC 网络路径。
- worker 不能派发任务，因此不需要 worker `cwd`。
- worker 发消息不带 `cwd`，只投递文字。
- 不做全局禁用 `cwd`：brain 的本地任务、跨目录任务仍然需要它；禁掉会损失现有能力。

## 10. 兼容与迁移

- 新 CLI 的 JSON 任务命令要求新 daemon；旧 daemon 返回 `daemon_too_old`，提示升级重启，不再回退到 `task-inbox/` 或旧 `task-out/` 文本。
- 旧 CLI 仍可走原有控制桥/收件箱；新 daemon 不删除这些入口，避免人类命令一夜失效。
- `task-status` 保留；新 Agent 应优先用 `task-show`。
- 配置型 Agent 的 `direct` 模式仍不自动写真实配置；用户显式 `wemind control-mcp install` 安装。`managed` 副本会自动写入 worker 角色的控制条目。
- `WEMIND_CONTROL_WORKER=0` 或 `WEMIND_CONTROL_MCP=0` 关闭 worker 控制 MCP；关闭后 worker 仍可用 JSON CLI 发消息。

## 11. 安全边界

- 所有任务查询/消息先按 owner 过滤；跨账号表现为 `task_not_found`。
- 控制 MCP 默认校验 Bearer token；`WEMIND_CONTROL_AUTH=0` 仅用于明确关闭认证的本地开发场景。
- worker 不能派发、不能结束、不能给自己发消息；这些是防误用，不是强隔离。
- 同一 OS 用户可以直接读 runtime token、伪造本地 HTTP；需要强隔离时使用独立 OS 用户/容器或任务级凭据，本期不承诺。
- `direct` 模式里如果 Agent 自己配置了 HTTP 版 `wemind_control`，WeMind 不修改用户配置；worker 进程的 `WEMIND_CONTROL_ROLE=worker` 只能约束 stdio proxy，不能给 HTTP 条目降权。这是 v1 的已知限制。
- 消息正文最多 16000 字（任务说明 4000 字）；任务列表最多 50 条；大文件走工作区路径或附件通道，不塞进任务消息。

## 12. 验收

### 12.1 自动化

- worker 角色 `tools/list` 不出现 `wemind_task_dispatch` / `wemind_task_stop`，但保留 inject。
- 任务 API：worker 派发/结束返回 `task_forbidden`；自消息返回 `self_message_forbidden`；重复 `requestId` 只入队一次。
- JSON CLI：成功/失败信封、退出码、stdout 纯 JSON；缺参也返回 JSON。
- 配置注入：`managed` 副本把 brain 的 `wemind_control` 替换为 worker 角色；`WEMIND_CONTROL_WORKER=0` 时移除；ACP 会话不重复追加。
- 任务消息：worker 注入带来源头，目标 `pendingInjects` 只增加一条；用户不额外收到“已记下”。

### 12.2 手工

1. brain 派任务 #A；#A 的 worker 执行 `task-list --json`，能看到 #A 和其它任务。
2. #A 执行 `task-reply <#B> "..." --from <#A> --json`，立即拿到 `delivery` 回执。
3. #B 正在跑时，消息排队；#B 当前回合结束后处理，不打断。
4. #B 用 `task-show <#A> --json` 或显式 `task-reply` 回复；#A 不会自动收到结果。
5. worker 执行 `wemind task "..." --json` 返回 `task_forbidden`。
6. 停掉 daemon 后 `task-list --json` 返回 `daemon_unavailable`，退出码 3。

## 13. 已知边界与后续

- 配置文件型 worker 的任务身份依赖显式 `from_task_id`；如果 Agent 忘记传，MCP 会返回 `worker_identity_required`，CLI 会提示 `--from`。
- 还没有做一次“真实 worker、无控制 MCP”的手工验收；需要确认它能从首轮 prompt 学会 `task-list --json`、`task-show --json`、`task-reply --from ... --json`，并完成一次互发消息。
- `expectsReply` 只是提示，没有强制回执超时；后续如需“等待结果”应做 daemon 内事件订阅，而不是 worker 直连。
- 任务 API 的幂等缓存只在内存，daemon 重启后失效；跨重启幂等需要持久化 `requestId`，本期不做。
- 队列/池满错误码已预留，但 v1 没有新增独立的发送限流；现有任务队列和 worker 池限制仍生效。
- `direct` Agent 自带 HTTP 控制条目的降权问题，后续可用 per-role token 或安装时改写条目解决。

## 14. 相关文档

- [控制 MCP：本地控制面设计与实现](控制MCP-本地控制面设计与实现.md)
- [brain 通过控制 MCP 主动派活设计与实现](brain-控制MCP-主动派活设计与实现.md)
- [远程任务（Worker）human-in-the-loop 设计与实现](<远程任务（Worker）human-in-the-loop 设计与实现.md>)
- [07 远程任务 Worker](../repowiki/07-远程任务-Worker.md)
- [接入控制 MCP](../接入方案/接入-控制-MCP.md)
