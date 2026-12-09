# AI 上下文：术语、数据流与速查

> **最后核对**：2026-11-30
>
> 配合根目录 [`AGENTS.md`](../../AGENTS.md) 使用：那里是 17 条硬约束速查和改代码流程；这里给数据流、内置 agent 和默认参数；术语见 [`术语表.md`](术语表.md)，磁盘数据见 [`速查-数据目录与环境变量.md`](../使用指南/速查-数据目录与环境变量.md)。找代码看 [`代码地图.md`](代码地图.md)，硬约束的完整说明和守卫测试看 [`硬约束.md`](硬约束.md)，坑与平台差异看 [`已知坑.md`](已知坑.md)，用词与写法看 [`写作约定.md`](写作约定.md)。
>
> 想知道用户侧“有哪些功能、怎么用”：看[功能手册](../功能手册/README.md)。
>
> 路径默认相对 `packages/wechat-daemon/src/`；`core/…` 指 `packages/wechat-ilink-core/src/`，`mcp/…` 指 `packages/wechat-mcp/src/`，`scripts/…` 相对仓库根。

## 0. 项目长什么样（30 秒）

WeMind 把个人微信变成 AI agent 的输入输出通道，两种形态互斥：

- **MCP server** `@wemind/wechat-mcp`（bin `wemind-mcp`）：MCP 客户端自己长轮询，客户端 agent 决定什么时候回。
- **daemon** `@wemind/cli`（命令 `wemind`）：daemon 自己长轮询，调用常驻 ACP 大脑（对话）和进程池 worker（任务）回复。

三个 package，依赖方向单向 `core ← mcp/daemon`：

| 包                          | 路径                         | 职责                                       | 发布                                             |
| --------------------------- | ---------------------------- | ------------------------------------------ | ------------------------------------------------ |
| `@wemind/wechat-ilink-core` | `packages/wechat-ilink-core` | iLink HTTP、类型、账号状态、加解密、二维码 | 私有（JIT 源码包，入口 `src/index.ts`，无 dist） |
| `@wemind/wechat-mcp`        | `packages/wechat-mcp`        | 6 个 MCP 工具                              | 已发布（bin `wemind-mcp`）                       |
| `@wemind/cli`               | `packages/wechat-daemon`     | daemon + ACP 大脑 + worker + CLI           | 已发布（命令 `wemind`）                          |

core 发布时由 tsdown 内联进两个 bin 包。同一个 bot token 同时只能有一个程序收消息，所以两种形态不能同时跑；包名 `@wemind/cli` 与命令名 `wemind` 是两件事。

控制 MCP 不是第四个包：它是 `@wemind/cli` 里的本地控制面（`control-mcp/server`、`control-mcp/client`、`control-mcp/shared`），daemon 在 `127.0.0.1` 上托管 HTTP 端点，stdio 客户端用 `wemind control-mcp proxy`；它不接收微信消息，也不替代 daemon。

## 1. 术语

见 [`术语表.md`](术语表.md)：最常查的 16 个词（带代码位置）在 §0，完整含义、中英对照和写作口径在后面。

## 2. 数据流

### daemon 形态

1. `cli.ts` → `cli/cli-dispatch.ts` → `daemon/boot/index.ts` 的 `runDaemon()`：单实例检查、预加载 adapter、校验大脑、启动下面几个循环和定时器。
2. `pollerLoop()` 调 core 的 `getUpdates()` 长轮询（缺省 35 秒，服务端返回 `longpolling_timeout_ms` 时改用该值）。每条消息：游标与去重（`maxMessageId` / `rememberMessageId`）→ 鉴权（`daemon/access.ts`）→ `extractInbound()` 拆出文字、附件、引用 → 识别指令 → `decideInboundRoute()` 分拣到收件人暂存、`fastQueue` 或 `msgQueue`。消息逐条分拣、不合并成一次 prompt；带附件的消息不进快车道（设了收件人时除外）。一批处理完写 `state.json`。
3. 快车道：`fastWorkerLoop()` → `handleFastItem()`。控制指令交给 `daemon/daemon-control.ts` 的 `handleControl()`；控制桥请求走同文件的 `handleControlRequest()`，两者共用下游命令函数。任务指令交给 `task-manager.ts` 的 `dispatchTask` / `injectTask` / `stopTask`。brain 回合内派活先经过 `daemon/task-delegation.ts` 的 10 秒 pending 窗口：最终回复发出后才启动计时，用户回「拒绝」只取消最后一条。
4. 控制 MCP：`daemon/boot/index.ts` 在 `initTasks()` 后启动 `control-mcp/server`，把 `wemind_daemon_status` / `wemind_task_*` / `wemind_help` 暴露给 brain（ACP 自动注入，或 config 型 Agent 显式 install）；stdio 客户端由 `wemind control-mcp proxy` 转发到 daemon。
5. 大脑队列：`workerLoop()` → 必要时拼交接前缀 → `handleMessage()`：下载入站媒体（`daemon/messaging/inbound-media.ts`）→ `askBrain()` → 进度提示与重试 → `sendReplyMedia()` 发图片和文件 → 发最终文字（长文转 `.md` 文件）。
6. ACP 层：`acp/acp-brain.ts` 负责进程与会话生命周期，`acp/protocol/acp-connection.ts` 负责帧、超时、模型与模式设置，`acp/protocol/acp-reverse.ts` 应答反向请求。
7. 发送：全部经 `SendPipeline`（串行、最小间隔 1.5 秒、按用户记额度、挂起补发）→ core 的 `sendMessage` / `sendItem` / `sendImage` / `sendFile`。
8. 任务：`injectTask` / `dispatchTask` → `worker-pool.acquire()` → `WorkerConn.ask()`；结果经 `setTaskPush` 回到 `daemon/loops/worker-loop.ts`，同样走 `sendReplyMedia` 和 `SendPipeline`。任务快照写 `task-state.json`，任务表写 `tasks.json`。

### MCP 形态

1. `mcp/index.ts` 用 stdio 注册 6 个工具：`login_qrcode`、`check_qrcode_status`、`logout`、`get_messages`、`send_text_message`、`send_typing`。
2. `get_messages`（`mcp/tools/messages.ts`）：长轮询 → 游标与去重 → 鉴权 → 更新 `contextTokens` → 返回文本（图片、文件、视频只给占位，不下载）。
3. `send_text_message`（`mcp/tools/send.ts`）：取该用户的 `context_token` 调 core 的 `sendMessage`；`-2` 只在 state 里有更新 token 时换 token 重试一次。

## 3. 磁盘上的数据

根目录 `WEMIND_ROOT` = `WEMIND_HOME` 或 `~/.wemind`；账号目录 `DATA_DIR` = `WECHAT_DATA_DIR` 或 `<根>/<WECHAT_ACCOUNT|default>`（`core/store/account.ts`）。账号数据按 `<根>/<key>/` 隔离，agent 定义在 `<根>/.agents/` 全机共享。

每个文件的含义、PID 文件格式、入站媒体清理规则和完整目录树，见 [`速查-数据目录与环境变量.md`](../使用指南/速查-数据目录与环境变量.md) §2。

## 4. 内置 agent 速查

定义在 `agents/definitions/*.json`。「auto」列是未配置大脑时的自动探测顺序（数字小的优先，来自 `adapters/builtin.ts` 的 `hints.autoProbe`）；空白表示需要显式选择。

| agent       | 启动命令                                           | 恢复会话    | 图片 | MCP 投递                            | auto |
| ----------- | -------------------------------------------------- | ----------- | ---- | ----------------------------------- | ---- |
| opencode    | `opencode acp`                                     | load→resume | ✅   | 配置文件（`opencode.json`）         | 10   |
| cline       | `cline --acp --auto-approve true`                  | load→resume | ❌   | 配置文件                            | 20   |
| qoder       | `qodercli --acp --yolo`                            | load→resume | ✅   | 配置文件（`settings.json`）         | 30   |
| gemini      | `gemini --acp --approval-mode yolo --skip-trust`   | load→resume | ✅   | 配置文件（`.gemini/settings.json`） | 40   |
| deepseek    | `dsh --profile acp`                                | 只有 resume | ❌   | ACP                                 | 50   |
| kiro        | `kiro-cli acp --trust-all-tools`                   | load→resume | ✅   | 配置文件（`settings/mcp.json`）     | 60   |
| claude-code | `claude-agent-acp`（适配器）                       | load→resume | ✅   | ACP                                 |      |
| codex       | `codex-acp`（适配器）                              | load→resume | ✅   | ACP（原生 `config.toml` 只读）      |      |
| copilot     | `copilot --acp --no-auto-update --allow-all-tools` | load→resume | ✅   | 配置文件（`mcp-config.json`）       |      |
| pi          | `pi-acp`（适配器，另需 `pi`）                      | load→resume | ✅   | 配置文件（`mcp.json`）              |      |

「MCP 投递」只在 managed 下由 WeMind 处理；direct 下 agent 自己读原生配置，WeMind 只补 overlay 的 `mcp.extra`。每个 agent 的细节与实测记录见 `docs/接入方案/接入-<名字>.md`。

几条不在表里的差异：`session/delete` 由各 agent 自己声明（opencode、qoder、claude-code、codex 有，DSH 回 `-32601`），WeMind 一律不调用，只删自己的登记；`session/load` 会回放历史帧，daemon 用 200ms 安静窗口（最多 3s）跳过；强杀后 DSH 用 `resume`、opencode 用 `load` 能接回同一会话。

## 5. 默认参数速查

| 项               | 默认值                                                                   | 位置                                                                         |
| ---------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| 大脑回合超时     | 首帧 25s、空闲 120s、上限 15 分钟                                        | `acp/acp-brain.ts`（`WECHAT_BRAIN_*_MS`）                                    |
| worker 回合超时  | 首帧 30s、空闲 180s（判卡死）；满 90 分钟只提醒、不杀                    | `tasks/worker-acp.ts`（`WEMIND_WORKER_*_MS`）                                |
| ACP 普通请求超时 | 30s                                                                      | `acp/acp-brain.ts`、`tasks/worker-acp.ts` 的 `REQ_TIMEOUT`                   |
| 切换大脑         | 等在途回合 30s、启动新大脑 120s                                          | `acp/brain-switch.ts`                                                        |
| 进程池           | 同时运行 3、空闲保留 2、空闲 5 分钟回收                                  | `tasks/worker-pool.ts` 的 `poolLimits()`；测试 `worker-pool.test.ts`         |
| 发送             | 最小间隔 1.5s、连发 10 条                                                | `daemon/loops/worker-loop.ts`、`daemon/turn/turn.ts`                         |
| 静默心跳         | 无帧超过 15s 时发一条进度（DSH 60s）                                     | `daemon/turn/turn.ts`（`WECHAT_BRAIN_HEARTBEAT_MS`）、定义里的 `heartbeatMs` |
| 挂起补发         | 每人最多 20 条、每条最多重试 3 次、每轮最多补 5 条                       | `daemon/messaging/pending-push.ts`、`send-pipeline.ts`                       |
| 收件人模式       | 空闲 3 分钟退出、附件并批静默 700ms（最长 3s）                           | `daemon/turn/turn.ts`（`WEMIND_MEDIA_*`）                                    |
| 入站媒体         | 保留 30 天、总量 1GB、单文件 100MB                                       | `daemon/messaging/media-store.ts`、core 的 `cdn/media.ts`                    |
| 出站文件         | 单个 25MB                                                                | `daemon/messaging/attachments.ts`                                            |
| 长回复           | 超过 7500 字节（≈2500 中文字）转 `.md` 文件（服务端实测上限 16384 字节） | `daemon/messaging/md-reply.ts`（`WECHAT_REPLY_FILE_THRESHOLD`）              |
| 敏感文件放行     | 默认 2 分钟、最长 30 分钟；被拦路径保留 30 分钟                          | `daemon/messaging/sensitive-allow.ts`                                        |
| `brain check`    | 60s                                                                      | `acp/brain-check.ts`                                                         |

全部环境变量见自动生成的表：[`docs/使用指南/速查-数据目录与环境变量.md`](../使用指南/速查-数据目录与环境变量.md)。

## 6. 深入阅读

- [`代码地图.md`](代码地图.md)：按任务找代码、支撑模块职责。
- [`硬约束.md`](硬约束.md)：17 条硬约束和 4 条流程规则的完整说明、边界、守卫测试。
- [`已知坑.md`](已知坑.md)：按主题检索的坑与各 agent 差异。
- [`写作约定.md`](写作约定.md)：文档、注释、用户文案的用词与写法。
- [系统架构](../repowiki/02-系统架构.md)、[ACP 大脑与副本](../repowiki/06-ACP-大脑与副本.md)、[开发指南](../repowiki/11-开发指南.md)。
