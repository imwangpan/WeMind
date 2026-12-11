# 5. daemon（wemind）

> 上一页：[4. MCP Server](04-MCP-Server.md) ｜ 下一页：[6. ACP 大脑与副本](06-ACP-大脑与副本.md)
>
> **最后核对**：2026-12-02

daemon 是 WeMind 的「完全体」：一个不依赖任何客户端、自己长轮询收消息、调用常驻 AI 大脑生成回复、自动回发的后台进程。本章聚焦 daemon 本体（`daemon/boot/index.ts` 与 `daemon/loops/`、`daemon/turn/`）的运行逻辑；大脑、worker、副本在后续章节展开。

## 5.1 模块全景

<!-- BEGIN:auto daemon-files -->

`src/` 是 **11 个一级目录及其二级目录**下的 160 个非测试源文件（另有 133 个与源码同目录的测试）。
<!-- END:auto daemon-files -->

下表按目录给出每个文件的职责。分层设计与迁移记录见 [`docs/设计文档/源码目录分层设计.md`](../设计文档/源码目录分层设计.md)。

```
packages/wechat-daemon/src/
├── cli.ts                    # bin 入口（wemind）：分发 daemon / _watchdog / 其余给 cli/manage
├── index.ts                  # 兼容导出（runDaemon / routing / turn-policy）
├── daemon/                   # 微信侧本体：启动装配、路由、控制、收件箱
│   ├── boot/                 # runDaemon 装配：context / instance / index
│   ├── loops/                # poller / 快车道 / worker 三个循环
│   ├── turn/                 # 回合编排、回复、媒体、进度策略
│   ├── queues.ts             # WorkQueue（push/take 防丢唤醒）
│   ├── daemon-context.ts     # QueuedMsg（队列消息类型）
│   ├── daemon-routing.ts     # 纯路由判定：入站 item 解析（文本/附件/引用）、快车道 / 控制与任务指令 / 错误分类与提示
│   ├── daemon-control.ts     # 微信控制指令与控制桥请求的分派（两入口共用实现）
│   ├── access.ts             # 发件人兜底鉴权（登录者 + allowFrom）
│   ├── control-inbox-runner.ts # 控制桥收件箱扫描（单条串行/过期不执行/失败必写应答）
│   ├── task-inbox-runner.ts  # 任务收件箱扫描（时间序/先删后做/出错回 ack）
│   ├── task-delegation.ts    # brain 主动派活：10 秒拒绝窗、MUST_SEND_VERBATIM 交接（→ 第 7 章）
│   ├── media-route.ts        # 任务收件人模式：附件待投递队列、防抖提交、超时退出
│   └── messaging/            # 外发与回复
│       ├── send-pipeline.ts  # 外发管线：串行链、节流、连发预算、旧 token 挂起/补发、任务推送让位、媒体/item 发送
│       ├── pending-push.ts   # 旧 token 期间失败外发的内存挂起队列（下一条消息到达后补发）
│       ├── poller-batch.ts   # 一批消息的计数重置与「全部做完」判定
│       ├── attachments.ts    # 出站附件：显式 [附件/文件/视频] 语法、realpath、敏感文件 denylist、拒绝网络路径、大小上限
│       ├── sensitive-allow.ts # 「允许敏感文件」放行窗口与待补发队列（进程内，默认 2 分钟、上限 30、队列 TTL 30 分钟）
│       ├── media-store.ts    # 入站媒体落盘：安全文件名、media/inbound 写入、TTL/总量清理
│       ├── voice.ts          # 无转写语音：SILK → 24kHz WAV（silk-wasm 动态加载，失败返回 null）
│       ├── md-reply.ts       # 长回复转 .md 文件
│       ├── image-reply.ts    # 从大脑回复提取图片引用并决定能否发图
│       └── image-url.ts      # 回复里图片 URL 的识别与规整
├── acp/                      # 常驻大脑与协议
│   ├── acp-brain.ts          # 常驻 ACP 进程、严格会话恢复、beginSwitch/drainTurn/warmup（→ 第 6 章）
│   ├── brain-switch.ts       # 运行时换大脑（预检/等在途回合结束/启动新大脑/回滚）（→ 第 6 章）
│   ├── brain-check.ts        # wemind brain check 的真 ACP 握手
│   └── protocol/             # brain / worker 共用协议层
│       ├── acp-process.ts   # ACP 进程层：spawn/写帧/读帧/退出/kill/dispose
│       ├── acp-connection.ts # 帧处理、请求与回合超时、模型/模式、load 后回放静默（→ 第 6 章）
│       ├── acp-reverse.ts    # 反向请求应答器（权限默认 yolo 放行；WEMIND_ACP_AUTO_ALLOW=0 恢复拒绝；未知 method 回 -32601）
│       └── acp-quiet.ts      # 恢复会话后等回放帧安静（200ms 静默窗口 / 最多 3s）
├── agents/                   # agent 定义、配置状态、direct / managed 运行时
│   ├── agent-definition.ts   # Agent 定义（数据面）契约：字段表、校验、JSON Schema（→ 第 6 章）
│   ├── agent-registry.ts     # 定义注册表：内置 JSON + ~/.wemind/.agents/*.json，校验/合并/坏定义
│   ├── agent-paths.ts        # 定义目录/来源文件路径（WEMIND_AGENTS_DIR 覆盖）
│   ├── agent-install.ts      # wemind agent add/remove：定义包复制、相对 adapter、来源记录
│   ├── agent-spec.ts         # wemind agent spec：字段说明书、JSON Schema、正反例
│   ├── agent-adapter.ts      # 外部 adapter hook 契约（apiVersion=1）
│   ├── agent-adapter-loader.ts # CJS 同步加载 / ESM 启动预加载、缓存与失败回滚
│   ├── definitions/          # 10 个内置 agent 定义（纯 JSON，构建期内联进产物）
│   ├── adapters/             # 内置 adapter hook 实现（Cline 凭据、kiro 引擎、DSH profile 等）
│   ├── brain-agents.ts       # resolveAgent、agentProblem、派生配置落盘（→ 第 6 章）
│   ├── brain-config.ts       # brain.json 读写
│   ├── brain-state.ts        # brain-runtime.json：daemon 实际生效的大脑
│   ├── agent-slot.ts         # brain/worker 的 agent 槽位（懒解析 + 记忆化，供热切换改写）
│   ├── profile-model.ts      # 真实 profile 的默认模型读取与「缺 - id: acp」提示
│   ├── cline-credentials.ts  # 从 Cline providers.json 派生 CLINE_PROVIDER/CLINE_API_KEY
│   ├── config/               # homeMode(direct/managed)、overlay、工作区、环境快照
│   │   ├── home-mode.ts      # runtime.json：direct（默认）/ managed
│   │   ├── runtime.ts        # 一次启动的 home/configDir/cwd/mediaDir 总装
│   │   ├── overlay.ts        # agent-overrides/<agent>.json（仅微信侧）
│   │   ├── workspace.ts      # workspace.json + 默认工作区
│   │   └── agent-config-writer.ts # 真实配置备份、并发校验、原子写
│   └── managed/              # managed 的 MCP 策略与记忆/技能继承
│       ├── mcp-brain.ts    # brain：direct 不重发 / managed 激活集（→ 第 6 章）
│       ├── mcp-worker.ts # worker：direct 不重发 / managed 全量 − wechat − EXCLUDE − disabled + overlay（→ 第 7 章）
│       ├── mcp-adapters.ts   # 按文件格式的 MCP 适配器（读写/剥离/ACP 转换/原生只读）
│       ├── agent-mcp.ts      # MCP 格式纯函数、wechat 判定与 ACP 转换
│       └── inherit.ts # 记忆/技能继承（junction/拷贝 + 继承清单；失败告警）
├── tasks/                    # 任务（worker）
│   ├── worker-acp.ts         # 任务 worker 的 ACP 客户端（class WorkerConn）（→ 第 7 章）
│   ├── worker-pool.ts        # worker 进程池：复用/回收/上限（→ 第 7 章）
│   ├── task-manager.ts       # 任务表：编号/编号寻址/停止（→ 第 7 章）
│   ├── task-store.ts         # 任务表写入磁盘 tasks.json（重启后续跑）（→ 第 7 章）
│   └── task-inbox.ts         # 任务收件箱两个通道（task-inbox/ 命令 + task-out/ 答复）
├── sessions/                 # 会话
│   ├── session-manager.ts    # 会话五条指令的实现层（→ 第 6 章）
│   ├── session-registry.ts   # 会话登记表统一入口（改名/删除 + re-export store/view）（→ 第 6 章）
│   ├── registry-store.ts     # 登记表存储层：读写/裁剪/登记刷新
│   ├── registry-view.ts      # 登记表视图层：引用解析/名字校验/列表渲染
│   ├── session-map.ts        # 当前会话表 brain-sessions.json / worker-sessions.json（→ 第 6 章）
│   └── handoff.ts            # 交接：摘要写入磁盘 + 作为前缀带上 + 答成才清除（→ 第 6 章）
├── cli/                      # 本地 CLI
│   ├── manage.ts             # 参数解析、switch 分派、帮助文本
│   ├── account-commands.ts   # list / adopt / logout / delete / start（账号维度）
│   ├── process-lifecycle.ts  # brainRecord、整树停止、startDaemon/stopDaemon/deleteGuard
│   ├── cli-context.ts        # CLI 共用上下文：账号选择、daemon/控制桥存活、viaBridge
│   ├── cli-dispatch.ts       # CLI 子命令注册与分发
│   ├── watchdog-runner.ts    # 自带后台守护进程（崩溃重拉、stdout/err 并入 daemon.log）
│   ├── pm2-runner.ts         # pm2 runner（--runner pm2）
│   └── subcommands/          # 主题命令实现
│       ├── cli-brain.ts      # brain* 命令（配置 / 自检 / 热切换 / 交接）
│       ├── cli-login.ts      # 扫码登录（独立暂存目录 / 二维码 / 登记 / 解除暂停）
│       ├── cli-session.ts    # session* 命令（读登记表 / 写走控制桥）
│       └── cli-task.ts       # task* 命令（文件桥写入 + 答复文案）
├── ipc/                      # 进程间与文本协议
│   ├── control-bridge.ts     # CLI↔daemon 控制桥（请求/应答/.bridge 凭据）（→ 第 7 章）
│   ├── file-bridge.ts        # 控制桥/任务收件箱共用的文件原语：原子写、按时间序读目录、过期清理
│   ├── chat-command-specs.ts # 微信/CLI 指令表（类型 + 规格 + owner-only 判定）
│   └── chat-commands.ts      # 整串锚定匹配与帮助渲染（COMMAND_SPECS 在 specs）
├── control-mcp/              # 本机控制 MCP：daemon 自己在 127.0.0.1 开的端点（→ 10.8）
│   ├── server/               # server.ts（HTTP/SSE、Host 与 Origin 校验）/ tools.ts（7 个工具）/ runtime.ts
│   ├── client/               # proxy.ts、proxy-backend.ts：stdio 客户端把调用转给本地端点
│   ├── shared/               # protocol.ts（control-mcp.json 契约）/ instructions.ts（工具说明）/ runtime.ts
│   └── config-install.ts     # control-mcp install/remove：给 config 型 Agent 写 MCP 副本
└── shared/                   # 通用工具
    ├── debug-env.ts          # 摘除 VS Code 调试器注入的 NODE_OPTIONS
    ├── version.ts            # 版本号唯一来源（运行时读 package.json）
    ├── process/
    │   ├── pid-record.ts     # brain.pid / workers.pid.json 身份记录
    │   ├── proc-identity.ts  # 进程身份校验（isAlive / matchesMarkers 等）
    │   └── spawn-agent.ts    # 统一 spawn（Windows .cmd 经 shell + 逐参数引号）
    └── io/
        ├── atomic-json.ts    # 原子写 JSON（临时文件 + rename）
        ├── line-decoder.ts   # stdout 行解码（容错非 JSON 日志行）
        └── log-rotate.ts     # RotatingLog：逐块追加 + 运行中轮转
```

## 5.2 启动流程（`runDaemon()`）

```mermaid
graph TD
    A["单实例守卫：daemon.pid 里已有本账号的存活进程<br/>→ 直接 exit 75（DAEMON_ALREADY_RUNNING）"]
    A --> B["seedSlots(loadBrainConfig()) → agentProblem(brain)<br/>大脑不可用 → exit 78（BRAIN_CONFIG）；后台守护据此停止重拉"]
    B --> B2["writeBrainState：落 brain-runtime.json<br/>（`wemind list` 的「实际生效」来源）<br/>任务大脑不可用只 WARN，不退出"]
    B2 --> C["loadAccount（未登录则 exit 1）"]
    C --> D["解析登录者 owner（WECHAT_OWNER_ID 或扫码登录者）<br/>→ addAllowFrom(owner) 种入白名单（迁移老账号）"]
    D --> E["写 daemon.pid + 注册 exit/SIGINT/SIGTERM 清理<br/>+ 全局 unhandledRejection / uncaughtException（只记录不退出）"]
    E --> F["ensureParityAccountDirs() + migrateLegacyHomes()<br/>+ ensureBrainHome() + ensureWorkerHome()<br/>两种模式都准备 workspace/{brain,worker}；direct 的 ensure*Home() 直接返回；managed 才准备 brain-home/worker-home 配置副本；按 TTL/总量清理 media/inbound"]
    F --> G["notifyStart 通知上线"]
    G --> H["接入 setTaskPush / setTaskTyping / setTaskStateSink / setTaskAckSink"]
    H --> I["clearTaskDirs + 启动 task-inbox 扫描定时器(1s)"]
    I --> J["clearControlDirs + markBridgeReady(自己的 pid)<br/>→ 清控制桥残留、写下「我认识桥」凭据<br/>+ 启动 control-inbox 扫描定时器(1s)"]
    J --> K["initTasks(DATA_DIR)：读回 tasks.json<br/>未完成的标「待继续」（**不**自动 spawn）"]
    K --> K2["startControlMcpServer：在 127.0.0.1 开本地 HTTP 端点<br/>写 control-mcp.json（url/token/auth）供 CLI proxy 与外部客户端读<br/>启动失败只 WARN，不影响微信收发"]
    K2 --> L["syncFromPointerMap：按当前会话表回填会话登记表<br/>（老账号首次迁移，幂等）"]
    L --> M["sweepWorkerPool 定时器(30s，unref)"]
    M --> N["pollerLoop（后台）"]
    M --> O["fastLoop（后台，控制/任务）"]
    M --> P["mainLoop（前台 await，只喂大脑）"]
```

两个关键防御：

- **全局异常处理器**：任何未捕获的 promise 拒绝/异常（多为瞬时网络 `fetch failed` 或回合内 send 被拒）只记录、不退出。此前的 `code=1` 静默崩溃就源于此类未捕获拒绝，会丢掉在途回合、把用户卡在心跳。
- **PID 文件**：写 `daemon.pid` 供管理命令精确定位停止；`exit`/`SIGINT`/`SIGTERM` 时清理，并 `killWorkerPool()` 收掉池里全部 worker（Windows 上子进程不随父进程退出，漏掉就是一堆孤儿 agent 进程）。

启动时的配置快照与待重载标记：daemon 启动 `readHomeMode(DATA_DIR)` 把 homeMode 快照成 `homeModeAtBoot`，poller / 快车道 / 微信设置告警只读这份快照，不逐条消息重读；`migrateLegacyHomes()` 改用 `readPersistedHomeMode()` 只看磁盘持久值，不受 `WEMIND_HOME_MODE` 一次性覆盖影响（避免持久 `managed` 账号的 `brain-home`/`worker-home` 被误备份）。启动同时读 `runtime.json` 的 `pendingReload` 标记：新进程已按当前配置启动，读后清掉并 WARN。配置/MCP 变更的重启走三态 `applied | queued | failed`（`restartForMcpChange()`）：有回合在跑就排到回合结束、不打断输出，并落盘 `pendingReload`。

## 5.3 poller / worker 解耦

这是 daemon 内部最重要的架构（动机见 [2. 系统架构](02-系统架构.md#daemon-内部poller--worker-解耦)）。三个并发循环 + 两个内存队列（`msgQueue` / `fastQueue`）+ 两个唤醒回调（`wakeWorker` / `wakeFast`）。

### pollerLoop —— 永不被大脑阻塞

```
while true:
  会话暂停中? → sleep 后 continue
  getUpdates(25s 长轮询)  ← 网络错误 catch + 2s 重试，不崩
  errcode -14? → pauseSession 1h（实测 errmsg 固定 session timeout，缺/错鉴权头也归这里）
  ret -1（游标无效）? → 清空 updatesBuf 落盘后立刻重拉（原样重试永远 -1）
  更新游标 get_updates_buf
  过滤 USER 且 compareMessageIds(message_id, lastMessageId) > 0
  先登记本批所有最新 context_token（worker 发送时取最新）
  逐条：seenMessageIds 去重 → 鉴权 → extractInbound（文本/附件/引用/未知 item）→ 重置发送配额
        → 按 isFastLane(text, facts, 附件数) 分拣到 fastQueue / msgQueue → 唤醒对应循环
```

`message_id` 是 uint64：poller 用字符串比较（`compareMessageIds`/`maxMessageId`），并把最近处理过的 200 个 ID 存进 `state.seenMessageIds`（防同一批/服务端重放时重复处理；**不要**指望它在旧 number 游标刚迁移时补历史。那时环是空的，防重放主防线是持久化的 `updatesBuf`）。**带附件的消息不进快车道**：控制/任务指令不处理附件，放快车道会静默丢文件，所以 `isFastLane` 收到附件数 > 0 时直接返回 false。

poller 对每条消息**先鉴权再处理**，并把所有最新 token 实时写进 `state.contextTokens`，这样即使大脑在处理旧消息，新消息的 token 也不会丢。

一批消息的收尾走 `poller-batch.ts` 的 `finishPollBatch()`：**先唤醒两个处理器，再 `saveState`**。顺序刻意如此。磁盘满/权限错误让持久化抛错时，只记一行 `save state failed`，已经入队的消息照常处理；反过来的话处理器会一直睡到用户下一条消息。

### fastLoop —— 控制/任务快车道

```
while true:
  会话暂停中? → sleep
  队列空? → 等 wakeFast
  取出一条消息 → handleControl / 任务路由（见 5.4）
```

控制指令与任务指令不经过大脑，**不该排在一条十几分钟的大脑回合后面**（否则「结束任务」「任务列表」「#2 继续」都会被饿死）。poller 入队时用 `isFastLane()` 分拣：`parseControl` / `parseTaskControl` 命中（裸「继续」不算，2026-12-09 起）。命令之间串行保序，只与大脑并发；发送仍走同一条 `replyChain` 和连发额度，不会乱序。

切脑 / 会话 / 交接虽然也在快车道，但它们要操作同一个 ACP 连接，仍会在 ACP 门口等当前回合结束。那是语义要求，不是排队阻塞。

### mainLoop —— 串行喂大脑

```
while true:
  会话暂停中? → sleep
  队列空? → 等 wakeWorker
  取出一条大脑消息 → handleMessage（见 5.4）
```

worker 串行处理，尊重 ACP 单 session 串行约束。`token` 用消息自己携带的 `context_token`，`latestToken()` 取该用户最新缓存 token（仅作 `-2` 参数错误时的兜底）。

## 5.4 消息路由

每条出队消息按优先级判定去向。路由分两段：**poller 先分拣队列**（快车道 / 大脑），快车道内部再按「控制 → 任务」判定。

```mermaid
graph TD
    M["poller 每条消息"] --> L{"isFastLane?<br/>控制/任务指令<br/>（裸「继续」不算）"}
    L -->|是| FQ["fastQueue → fastLoop"]
    L -->|否| BQ["msgQueue → mainLoop"]
    FQ --> C0{"是不是「仅登录者」命令<br/>且发送者不是登录者?"}
    C0 -->|是| H0["短提示拒绝<br/>（**不转发给大脑**）"]
    C0 -->|否| C1{"parseControl?<br/>MCP / 新会话 / 会话列表 / 恢复 / 重命名 / 删除 / 切脑 / 交接 / 工作区 / 微信配置 / 帮助"}
    C1 -->|是| H1["handleControl<br/>（各自处理；切脑/交接仅登录者）"]
    C1 -->|否| C2{"parseTaskControl?"}
    C2 -->|结束任务/全部结束/任务列表/全部继续/#n/发给任务 n| H2["stopTask / renderTaskList / resumeAllInterrupted / 发给指定编号<br/>（裸 #n = 设收件人；全部结束连「待继续」记录一起清）"]
    C2 -->|任务：/ &gt;/ 任务 &lt;agent&gt;：| H3["有任务→发给它<br/>无任务或指定了 agent→dispatchTask"]
    C2 -->|否| BQ2["交回 msgQueue"]
    BQ --> C3{"parseBrainEscape?<br/>问大脑 xxx"}
    C3 -->|是| H4["强制走 brain"]
    C3 -->|否| H6["handleMessage → brain（默认）"]
```

三种「明确性」：`任务：`/`>`/`#n 正文` 强制发任务、`问大脑`/`给大脑：`/`大脑：`/`brain:` 强制发 brain、**无前缀默认走 brain**。裸「继续 / 接着跑 / continue」不再交给任务（2026-12-09 收缩）：它只在连发上限暂停时恢复进度，其余按普通消息走大脑；续跑用 `#n 继续` 或「全部继续」。

**收件人模式（2026-11-16 起，非文本进任务）**：只有 `#2`（裸编号）/ `发给任务 2` 把任务设为收件人、不发内容；`任务：`/`#2 正文`/`继续` 都**不会**自动设置收件人。设好后，**不带前缀的文字与附件都交给它**（`media-route.ts` 的 `MediaRoute`，按发送者隔离、内存态）：附件先入**待投递队列**，等下一句文字或 `好了`/`就这样` 一起提交成一个回合（提交前等队列安静 700ms，`WEMIND_MEDIA_FLUSH_DEBOUNCE_MS`，0 = 关闭，总上限 3s）。收件人分**两档**（2026-12-07 起）：`#2` 是 180 秒滑动 TTL 的**临时档**，`默认收件人 #2`（`/to 2`）是不超时的**常驻档**；`recipient()` 解析顺序是「临时档 → 常驻档 → 大脑」，所以临时档到期是**回退常驻**而不是回大脑；`默认收件人 大脑`/`回到大脑` 两档一起清；任务结束或记录消失时 `clearPointingTo()` 只清指着它的那一档并回执（`📭 收件人已回到大脑。`）。`回到大脑` 退出、`问大脑：…` 只逃逸一句、任务结束或 `结束任务` 自动退出、3 分钟无活动（`WEMIND_MEDIA_RECIPIENT_TTL_MS`）滑动超时后自动退出并回执。没有收件人时，**带附件（图片/文件/视频/无转写语音）的消息仍然一律给 brain**：`isFastLane()` 把附件数纳入判断。**有微信转写的语音是纯文本，不算附件**（`extractInbound` 只把无转写语音放进 `attachments`），所以语音版「结束任务」「#2 继续」照常生效。引用消息作为内联前缀进入 brain prompt（`[引用消息] 标题 | 正文`；只有 `svr_id` 时写「引用消息内容未缓存」）。纯未知 item 类型会收到明确提示（列出 type），不静默丢。

**命令层（1.2.0 起）**：解析与帮助**同表驱动**（`chat-command-specs.ts` 的 `COMMAND_SPECS`），中文与斜杠双轨、`/ai` 是统一入口前缀（`/ai` 列可选、`/ai brain X`、`/ai task X`），中文（`切换大脑`、`切换任务大脑`）与旧斜杠（`/brain`、`/worker`）是等价别名。`帮助`/`/help` 按角色裁剪（非登录者看不到「仅登录者」命令）。

**权限模型**：指令按**作用范围**分两档，**整个账号**（`MCP` 列出；`加载`/`卸载` 在 `managed` 下换全账号激活集、`direct` 下原样转给 Agent；`AI`/`切换大脑`/`切换任务大脑`/`交接`/工作区/`微信配置 查看` 操作的是全账号状态）与**登录者自己的**（会话与任务类：按 `userId` 隔离，别人的会话永远不出现在你的列表里，任务也按人隔离）。其中 **7 类 owner-only**（`AI` / `切换大脑` / `切换任务大脑` / `交接` / `允许敏感文件` / `工作区` 三条 / `微信配置 查看`）在代码里额外校验（非登录者发只会得到一句短提示、**不转发给大脑**，避免它「意外回答」一条自己无权执行的命令）。这是**兜底校验**：微信平台只把消息发送给登录者本人，所以正常不会触发。`帮助` 对所有人开放。

「登录者」（owner）= **扫码登录这个 bot 的那个微信号**（`WECHAT_OWNER_ID` 可覆盖；启动时被种进 `allowFrom`，见 §5.2）。它跟「账号之间」没有关系。**每个账号各有自己的 daemon 与登录者，不存在能管别的账号的「主号」**；多账号下换大脑的范围与两个入口（微信 / 本机 CLI）的区别见 [6. ACP 大脑与副本](06-ACP-大脑与副本.md#多账号下的范围两个入口)。

| 指令                                           | 作用                                                                                                                                                                                              | 作用范围                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `MCP` / `列出 MCP` / `/mcp` / `mcp list`       | 列出可选与已激活的 MCP                                                                                                                                                                            | 整个账号                                    |
| `加载 <名>` / `load <名>`                      | `managed`：激活某 MCP（激活集真变了才按三态重启：`applied` 立即 / `queued` 排到回合结束且写 `runtime.json` 的 `pendingReload` / `failed` 切脑中不重启，都**如实回执**）；`direct`：原样转给 Agent | `managed` 整个账号 / `direct` 由 Agent 处理 |
| `卸载 <名>` / `unload <名>`                    | `managed`：移除某 MCP（同样三态重启与如实回执）；`direct`：原样转给 Agent                                                                                                                         | `managed` 整个账号 / `direct` 由 Agent 处理 |
| `工作区`                                       | 查看 brain 默认工作区                                                                                                                                                                             | 整个账号（仅登录者）                        |
| `设置工作区 <绝对路径>`                        | 设置 brain 默认工作区（新会话生效）                                                                                                                                                               | 整个账号（仅登录者）                        |
| `重置工作区`                                   | 恢复 brain 默认工作区（`workspace.mode=default`）                                                                                                                                                 | 整个账号（仅登录者）                        |
| `微信配置 查看 <agent>`                        | 只读查看该 agent 的微信侧 overlay                                                                                                                                                                 | 整个账号（仅登录者）                        |
| `切换大脑 [名]` · `/ai brain` · `/brain`       | **热切换**对话大脑（§6.2）                                                                                                                                                                        | 整个账号（仅登录者）                        |
| `切换任务大脑 [名]` · `/ai task` · `/worker`   | 设默认任务大脑（**本次运行内一直生效**，不写入磁盘）                                                                                                                                              | 整个账号（仅登录者）                        |
| `AI` / `AI 列表` · `/ai`                       | 列可选 agent + 当前对话大脑 / 默认任务大脑                                                                                                                                                        | 整个账号（仅登录者）                        |
| `交接` · `/handoff`                            | 生成交接摘要（切走后第一条消息带上一次）                                                                                                                                                          | 整个账号（仅登录者）                        |
| `新会话 [名字]` · `/new`                       | 开启新 ACP 会话（可命名）                                                                                                                                                                         | 登录者的会话                                |
| `会话列表 [页]` · `/sessions`                  | 本人的会话（当前大脑），末尾提示其它大脑另有 N 条                                                                                                                                                 | 登录者的会话                                |
| `恢复会话 <序号\|名字\|id前缀>` · `/resume`    | 严格恢复（失败不改当前会话）                                                                                                                                                                      | 登录者的会话                                |
| `重命名会话 <序号\|名字> <新名字>` · `/rename` | 给登记表改名；旧名字带空格时用引号括起来（`"旧 名字"` / `“旧 名字”` / `「旧 名字」`）                                                                                                             | 登录者的会话                                |
| `删除会话 <序号>` · `/delete`                  | 删登记项（当前会话被删则同时清当前会话记录）                                                                                                                                                      | 登录者的会话                                |
| `帮助` · `/help`                               | 全部指令，按角色裁剪                                                                                                                                                                              | 全部                                        |

## 5.5 回合编排（handleMessage）

`handleMessage` 是处理一条「给大脑的消息」的完整编排，串起打字保活、延迟确认、进度反馈、入站媒体、调用大脑、重试、发图/文件、长回复转文件。

```mermaid
graph TD
    S["开始：setTyping(typing)"] --> KA["keepAlive 定时器 5s 续打字"]
    KA --> ACK["第 5s 即时确认：此前没有任何可见进度才发 🤖 收到，正在处理…"]
    ACK --> N15["第 15s 第二条：正文已开始→✍️ 正在整理回复…<br/>否则→⏳ 还在处理中…（距上一条非确认进度 ≥5s）"]
    N15 --> HB["heartbeat 定时器 90s 静默心跳"]
    HB --> MEDIA{"有入站媒体?"}
    MEDIA -->|图片| DL["downloadImage → base64（ACP image 块）"]
    MEDIA -->|文件/视频/无转写语音| SAVE["downloadMediaBuffer → media/inbound（绝对路径进 prompt）"]
    MEDIA -->|否| RUN
    DL --> RUN["runWithRetry → askBrain（流式）"]
    SAVE --> RUN
    RUN --> PROG["onProgress：tool/answer/thinking/activity<br/>→ 节流后发进度（工具优先发 item 11/12）"]
    RUN --> ANS["拿到回复文本"]
    ANS --> EXIMG["extractImages 提取图片引用"]
    EXIMG --> EXATT["extractAttachments 提取 [附件]/[文件]/[视频]"]
    EXATT --> SENDIMG["逐个 sendImage / sendFile（失败附原路径或链接）"]
    SENDIMG --> LONG{"正文 > 7500 字节?"}
    LONG -->|是| MD["sendMdOrdered → .md 文件"]
    LONG -->|否| TXT["sendOrdered → 文本（FINISH）"]
```

进度消息分级（节流避免触发限流）：

| 进度                                                           | 触发时机                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `🤖 收到，正在处理…`                                           | 回合满 5s，且此前没有任何可见进度；有附件时用附件提示代替                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `🖼️ 收到 N 张图片，下载识别中…`                                | 有入站图片（兼作确认）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `📎 收到 N 个附件，下载中…`                                    | 有文件/视频/无转写语音，或图片与其它附件混合                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 文本工具步骤 `🔧 步骤 N 开始：…` / `✅ 步骤 N 完成：…`（默认） | **只报关键节点**：ACP `tool_call` 的 `kind` ∈ `execute`/`edit`/`write`/`delete`/`move`（`daemon/turn/turn-policy.ts:isKeyToolKind`）；`read`/`search`/`fetch`/`think`/`other` 与缺失 kind 一律静默（宁可少发，不可刷屏）。start 每 15s 最多一条；**只有耗时 ≥10s 的工具才补发 ✅ 完成提示**；end 与自己的 start 成对发，不受该间隔限制；没发过 start 的工具不发 end）；步骤号只在**真正发出**时递增（额度用尽/等待「继续」期间不发、也不占号）；文案优先用 purpose，否则从 `rawInput` 的 command/路径/query 提取并截断 60 字。结构化 item 11/12 需 `WECHAT_TOOL_PROGRESS_ITEMS=1` 才启用——微信客户端目前不渲染，默认关闭 |
| `🤔 还在思考/检索中…`                                          | 静默满 90s 第 1 次（`HEARTBEAT_DEFAULT_MS`，可被 Agent 的 `heartbeatMs` 或 `WECHAT_BRAIN_HEARTBEAT_MS` 覆盖）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `⏳ 仍在处理中…（已 X 秒）`                                    | 静默第 2 次起                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `⏳ 还在处理中…`                                               | 回合满 15s、正文尚未开始，且距上一条非确认进度 ≥5s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `✍️ 正在整理回复…`                                             | 第 15s 第二条时正文已开始（否则该条为 `⏳ 还在处理中…`）；15s 之后不再补发第三条固定提示                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

三档按**最终答案发出时间**分（不是 Agent 首字时间）：`<5s` 只发最终答案；`5–15s` 第 5s 发确认；`≥15s` 第 5s 确认、第 15s 第二条。工具步骤/心跳/图片/重试提示都算「已有可见进度」：5s 前有进度就不发确认，第 15s 第二条要求距上一条非确认进度 ≥5s（不满足则跳过，不延后补发）。最终答案开始发送或回合失败时，两个定时器都会取消，不会在答案后再补进度。`daemon/turn/turn.ts` 的 90s 心跳在无 activity 帧时持续发，接入 committed-only agent 要看 `handleAcpFrame()` 把 `session/prompt` 的**响应帧**也算首帧（这类 agent 只在回合结束回一帧，不误报 -1），`clearAcpTurn()` 同时归零 `startedAt` / `firstFrameAt` / `sessionId`，回合计时不串到下一轮。

「正在输入中」（typing）每 5 秒续发（客户端约 5–8s 自动过期），**延迟确认和等待期间一直有指示**，且**不计入**连续发送上限；每发出一条进度文本后会**立刻补发一次 typing**（文本消息会把客户端的「正在输入」顶掉，不补发的话快回合全程看不到指示）。

### 错误分类与重试

`brainFailurePlan` 决定一次大脑失败要不要重试、重试几次；`brainErrorMessage` 给用户一句能照做的提示：

| 类型          | 触发特征                                                                                                 | 最大尝试 | 失败提示                                                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider：…` | 余额/额度不足、密钥/鉴权、计费、模型不存在（**永久错误**，`providerIssue()` 认，与任务侧同一张关键字表） | **1 次** | `这次没答上来：<原因>。这类问题重试不会好——把账号/模型处理好后，把消息再发一次就行`（其中「密钥/鉴权」「模型不可用」两类追加一句：刚在本机改过登录态或模型配置的，还要重启一次 daemon（`wemind restart`）才会读到） |
| `backend`     | `-32603` / overloaded / rate limit / 429 / 503                                                           | 3 次     | 模型后端临时出错                                                                                                                                                                                                    |
| `timeout`     | `session/prompt` 的 idle/no-first-frame timeout                                                          | **1 次** | 处理超时被中断（idle/首帧已在回合内重建+`session/load`+重试一次，这里再试只会把总时长翻倍）                                                                                                                         |
| `other`       | 其它                                                                                                     | 2 次     | 通用出错                                                                                                                                                                                                            |

为什么要单列 provider 一类：这类错误（如 DeepSeek 的 `Insufficient Balance`）被 agent 包成 `-32603 ... turn failed: …`，只按协议错误码看会当成「后端瞬时错误」。于是白重试 3 次，而**每次重试都要先冷启动一个 agent 进程**，最后给用户的还是「稍后把消息再发一次」这种没用的建议。判定**限流优先**（`rate limit`/`per minute`/`overloaded` 等一律不算 provider 问题，仍走 backend 重试），与任务侧同一口径。

## 5.6 连续发送上限管理（关键机制）

这是项目踩坑最深、也最巧妙的一处。

**问题**：iLink 限制 bot 在用户回复前能**连续发送的消息数**（实测约 10；超出服务端以 `ret=-2` 拒绝并丢消息）。重任务每 15s 发一条进度，6.5 分钟会发 20+ 条 → 第约 10 条后被拒，而**最终答案恰好排在最后被丢**。

**解法**（多个机制叠加）：

```mermaid
graph TD
    A["全局发送节流<br/>MIN_SEND_GAP_MS=1500<br/>任意两条 ≥1.5s"] --> B
    B["按用户跨回合的发送计数<br/>budgetOf(to).count"] --> C{"count ≥ 上限-2<br/>（默认第 8 条）?"}
    C -->|是| D["发『接近上限，回复继续』提示<br/>进入 awaiting 等待段<br/>停发进度、靠 typing 撑存活<br/>留最后一条额度给最终答案"]
    C -->|否| E["正常发进度（GENERATING）"]
    F["用户发任何消息<br/>（照抄服务端规则）"] --> G["重置 count = inflightSends<br/>（不清零：在途的仍占额度）+ 退出 awaiting"]
    H["回『继续』(等待段)"] --> I["换新 token 恢复进度<br/>仅作恢复信号、不入队"]
```

要点：

- **回合内还有一道封顶**（2026-12-12）：`daemon-routing.ts` 的 `MAX_PROGRESS_PER_TURN = 3`，`turn.ts` 的 `emitProgress()` 用 `progressSentThisTurn` 计数，超过就静默并置 `turnBudgetExhausted`，最终答案前补一句「（这轮进度提示已用完…）」；连发额度真到线时不再发下面那句「接近上限」，只在多任务并行、别的任务先占额度时才可能看到它。踩过的坑：只把心跳调到 90s 没有用——额度是跨回合累计的，一条 1790 秒的回合仍然发了 10 条。
- **计数按用户、跨回合维护**（`budgetOf(to)`），只在该用户发来任何消息时重置 —— 照抄服务端「距上一条用户消息计数」的规则。重置**不是清零**，而是 `count = inflightCount(from)`：上一回合还没上线路的发送（`replyChain` 里排着的、正在补发的）仍会落在这条消息之后、占新窗口额度（`daemon/loops/poller.ts` 的 `b.count = sends.inflightCount(from)`）。这修正了「新任务从 0 计数撞上限」的 bug，也防「误以为额度还满、最终答案被限流丢掉」。
- 进度/中间消息用 `GENERATING`，仅最终答案用 `FINISH`（见 [3. 协议内核](03-iLink-协议内核.md#关键枚举)）。
- 最终答案占等待段预留的最后一条额度。
- **媒体也占额度**：每张图、每个文件/视频各计一条，并走同一条 `replyChain`；额度不够时不再发，改为在最终文字里附原链接/原路径（不抢最终答案的最后一条）。
- **任务推送让位**：大脑回合已到「上限-2」时，`setTaskPush` 不抢最后一条额度，先延后；回合结束后还有额度就立刻发，否则转 `pending-push` 等用户下一条消息补发。

### 串行发送链

这些发送编排在 `send-pipeline.ts` 的 `SendPipeline` 里（`daemon/boot/index.ts` 只注入真实发送函数与账号）：`sendOrdered` / `sendMdOrdered` 用一个 `replyChain` Promise 串联所有发送，保证多条消息（进度/答案）按入队顺序送达、不并发乱序，并在每条前补足 `minGapMs` 间隔。类可注入假的发送函数与可控时钟，`send-pipeline.test.ts` 覆盖串行、预算、挂起补发与让位。

`reply` 内置错误恢复：遇 `ret=-2`（param_error）**只在 `fallbackToken` 与该回合 token 不同时**换它重试一次，没有更新的 token 就直接抛出（交给 `SendPipeline` 挂起/上报）；遇可重试传输错误退避 1.5s 重试一次。依据是 2026-12-05 真机实测（[记录](../审查与质量记录/实测-iLink服务端行为-2026-12-05.md)）：`-2` 只有「连续发送超限」和「token 认不出」两种，超限等 5 分钟仍是 -2、对方发来新消息（新回合）才恢复，用同一个 token 原地退避重试必然再被拒一次——只白占一次请求，还可能把该留给最终答案的额度挤掉。

**重启后的旧 token 与挂起补发**：`state.contextTokens` 是从磁盘恢复的，daemon 启动后里面还是上次运行留下的 `context_token`，而新 token 只有该用户发来下一条消息时才到。这段时间里「不在某个回合内」的外发（任务结果 `setTaskPush` 与 CLI 指令答复 `sendNotice`）必然 `ret=-2 (prepare failed)`，重试仍是同一个旧 token。这类「必须送达」的发送带一个 `onError`：**只在该用户本进程还没发过消息时**把失败的外发按收件人挂进 `pending-push.ts` 的内存队列（每人上限 20 条、超出丢最旧）；一旦本进程收到过该用户的消息（`freshTokenUsers`），之后的 `-2` 就当作限流、不再挂起。否则会把过时的答复拖到用户下一条消息，反而更乱。poller 在本批消息的计数重置**全部做完之后**调用 `flushHeldPushes`（每个发件人一次，用该用户最新的 token）：补发也算这条消息之后的连发数，所以要占额度，而且不能放在逐条处理里。同一批里后一条消息的 reset 会把补发的计数抹掉。补发量受两重限制：**每轮最多 5 条**、且**不越过本回合留给答复的额度**（`CONSEC_SEND_LIMIT - 2 - 已发数`，不够就先留在队列里）；剩下的留给后续消息。补发先进 `replyChain`，排在该批消息触发的进度/答案之前。另外，重置计数不再直接清零：已经进了 `replyChain`、会在本条消息之后才上线路的发送（上一回合没发完的、正在补发的）仍占新窗口额度，重置时按 `inflightSends` 把它们算进来。否则本回合会误以为额度还满，把最终答案挤到限流上。补发仍失败（任何原因，传输错误也说明没送达）就重新挂起，同一条最多补发 `PENDING_PUSH_MAX_TRIES=3` 次，之后放弃并记日志，防一条永远被服务端拒绝的内容每次发消息都拖着 `replyChain`。回合内的普通回复（进度/答案）不挂起。它们本来就带着刚到的 token；长回复的 `.md` 文件路径（`sendMdOrdered`）、图片（`sendImageOrdered`）与文件/视频（`sendFileOrdered`）也走 `replyChain`，发送失败时最终文字会兜底或附原路径/链接。图片与文件不能像文本那样挂起补发（没有可重放的内容），但同样计入连发额度并给最终文字留最后一条。结构化进度 item 走 `sendItemOrdered`：失败且给了回退文本时，在同一条串行位上改发文本进度（回退成功不算投递失败，但文本是可见消息，由 `onFallback` 回调补计一条连发额度并顶替 5s/15s 固定提示）；两种形式都失败才交给 `onSendError`。队列只在内存里，daemon 再重启一次就丢（任务结果仍保留在 `tasks.json`）。

## 5.7 收发富媒体与消息类型

### 入站

| item 类型              | 处理                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TEXT`                 | `extractInbound()` 收集文本（多条用换行拼接）；引用的 `ref_msg` 变成 `[引用消息] …` 前缀                                                                                                                                             |
| `IMAGE`                | `downloadImage` 下载解密 → `sniffMime` → 作为 ACP image 块喂大脑（前提是预设 `images` 为真，见 §6）                                                                                                                                  |
| `VOICE`                | 有微信转写：转写文本直接进 prompt，**不下载、不进 `attachments`**（否则会误报附件并挡住语音指令的快车道）；无转写：`downloadMediaBuffer` → `silk-wasm` 解码 24kHz mono → WAV（失败保留原始 SILK），存盘并把路径/格式/时长写进 prompt |
| `FILE`                 | `downloadMediaBuffer` → `media/inbound/<messageId>-<安全文件名>`，prompt 写「名称/大小/本地路径」                                                                                                                                    |
| `VIDEO`                | 同上，文件名固定 `video.mp4`，prompt 写「大小/时长/本地路径」                                                                                                                                                                        |
| 其它 / 工具 item 11/12 | 未知类型计入 `unsupportedTypes`；只有未知类型时明确告知用户；入站工具 item 直接忽略（它们只用于出站进度）                                                                                                                            |

- **落盘位置**：默认 `direct` 是 `<账号>/media/inbound`，`managed` 才是 `<managed>/media/inbound`。prompt 同时给绝对路径，agent 用文件工具可直接读。目录 0700、文件 0600（POSIX）。
- **文件名安全**：`safeMediaFileName()` 去掉路径分隔符/控制字符、替换 Windows 非法字符、给保留名（`CON`/`NUL`/`COM1`…）加后缀、保留扩展名；同名用 `-1`/`-2` 后缀，绝不覆盖。
- **清理**：`saveInboundMedia()` 每次写入后问一次 `pruneInboundMediaIfDue()`，daemon 启动时也调一次（时钟为「从未清理」→ 必执行）；真正清理至少间隔 1 小时，避免同一批附件重复扫目录（挂在 poller 主循环上没有必要，目录只在写入时才增长）。**节流按目录分别记时**（`lastPruneByDir`，`resetInboundMediaPruneClock()` 清整张表）：`direct` 与 `managed` 两份 inbound 目录各自记时，不互相饿死一小时。每次先删超过 `WECHAT_MEDIA_TTL_DAYS`（默认 30 天）的文件，再按 `WECHAT_MEDIA_MAX_MB`（默认 1GB）从最旧开始删；best-effort，失败不影响消息处理。
- **大小上限**：入站文件/视频/语音默认 `WECHAT_INBOUND_MEDIA_MAX_MB=100`；图片仍走图片专用链路（20MB 上限）。
- **降级**：所有附件都下载失败时，有文字就只按文字回答（并注明哪些附件没下来）；没有任何可处理内容才拒绝。**不会**拿空 prompt 白问一回合。
- **图片能力**：`supportsImages()` 读 agent 预设字段（不解析 `initialize` 回包）；agent 不支持或有图片失败时，`planImageTurn()` 决定「有文字就按文字答 / 没文字才拒绝」。

### 出站

- **发图**：`extractImages` 从大脑回复里提取 Markdown `![](src)` 或裸图片 URL → `resolveImageBytes` 下载/读取 → `sendImage` 发出，剩余文本另发。下载带 15s 超时 + 浏览器 UA（规避图床热链 403）、10MB 上限；失败的图把原链接附文本发给用户（不静默丢图）。URL 逐跳过安全闸（`image-url.ts` 的 `assertPublicHttpUrl`）：非 http(s)、本机/私网/CGNAT/链路本地/组播（含 IPv6 与 `::ffff:` 映射）以及解析到这些地址的域名都拒绝；重定向手动跟随、每跳复查、最多 3 跳——防大脑输出被提示注入成内网 SSRF。本地文件绝对路径不受影响（那是大脑自己就能读的文件）。
- **发文件/视频**：大脑必须显式写 `[附件](file:///绝对路径)` / `[文件](...)` / `[视频](...)`（路径含 `)` 时写 `[附件](<路径>)`；普通形式遇到 `(` 或 `<` 不猜、整段保留为正文；没有附件链接时正文原样返回，不 trim、不压缩空行）。`extractAttachments()` 只认这三种标签（普通 Markdown 链接保留在正文，不误发）；`file://` 只接受空 host（`localhost` 会被 WHATWG URL 规范化为空 host，等价 `file:///`），**UNC `\\server\share` 与 `file://host/...` 一律拒绝**（避免 `realpath`/`stat` 触发 SMB 认证；软链接/junction 先看链接目标、再看 realpath 结果），Windows 还拒绝 **NTFS 数据流**（`account.json::$DATA` 可绕过按名规则）；必须是绝对路径；`realpathSync` 后过敏感文件 denylist（数据状态文件、agent 登录态与 `.auth/`、数据目录（含 `brain-home` / `worker-home`）与 preset `realHome` 下的 `settings.json`/`models*.json`、密钥，见 `AGENTS.md` 的「收发文件和图片」与 `attachments.test.ts`）与单文件 `WECHAT_OUTBOUND_FILE_MAX_MB`（默认 25MB）；按标签或扩展名判 `file`/`video`，`sendFileOrdered` 逐条发出。失败/额度不足的原因会归并成附注写进最终文本（`attachmentFailureNote`），用户仍能看到原路径。需要临时外发敏感文件时，登录者发微信指令 `允许敏感文件 [分钟]`（默认 2 分钟、上限 30）：`sensitive-allow.ts` 在**本进程内**记一个截止时间，窗口内 `resolveAttachment` 只跳过敏感名单，UNC/数据流/大小上限照旧；日志会写「敏感文件已临时放行」。被拦下的附件会按用户记进内存队列（30 分钟 TTL、最多 20 条），回这条指令时先开窗再补发，所以**先开后发、先拦后放两种顺序都成立**。窗口与队列都不落盘，重启即失效。
- **代码块里的不算**：提取前先过 `maskCodeRegions()`（`messaging/markdown-code.ts`），把围栏代码块与行内代码遮成等长空白。大脑或 worker 只是举例说「视频写 `[视频](file:///…)` 这样」时，不会被当成真要发的文件去读盘/下载。
- **发语音**：不做。微信语音回复需要 TTS + SILK，且体验通常不如文本；大脑要表达「语音」时按文件发。
- **发工具进度**：默认发文本「步骤 N」。结构化 item（`TOOL_CALL_START=11` / `TOOL_CALL_RESULT=12`）需 `WECHAT_TOOL_PROGRESS_ITEMS=1` 才启用；代码已对齐官方 2.4.10（`FINISH` + 本回合 `run_id`，不占连发额度、不顶替固定提示；回退文本计额度），但**微信客户端目前不渲染**（服务端 200/空响应/不分配 `message_id`，多家第三方实测一致），所以默认关闭。等微信端开放后改回默认开启即可。真机异常见 [`docs/ai/已知坑.md`](../ai/已知坑.md) 的「工具进度 item」条。

### 消息 ID 与引用

- `message_id` 是 uint64，poller 用字符串比较；`seenMessageIds` 去重环防同批/服务端重放（旧 number 游标刚迁移时环是空的，历史防重放仍靠持久化 `updatesBuf`）。MCP 形态的 `get_messages` 也走同一套 core 函数。
- 引用只做内联：`title` + `message_item` 文本 → `[引用消息] …`；只有 `svr_id` 时「引用消息内容未缓存」。不维护消息缓存、不下载被引用的原媒体。

## 5.8 长回复转 .md（md-reply.ts）

任何 `FINISH` 文本（大脑最终答案、任务结果推送、指令回执、系统通知）超过阈值（`LONG_REPLY_THRESHOLD`，默认 15000 **字节**，`WECHAT_REPLY_FILE_THRESHOLD` 覆盖，`SendPipelineDeps.mdThreshold` 可单独指定）时，作为**单个 `.md` 文件**发送而非拆成多条文本，规避服务端单条 16384 字节上限、阅读完整。判断在 `SendPipeline.sendOrdered` 一处做。

`generateTitle` 由内容生成文件名（取首个 Markdown 标题或首个非空行，清洗为合法文件名）；`buildMdReply` 在内存里构造 buffer（正文无标题则前置一个 H1）。发文件失败时兜底回退为文本。

## 5.9 本地命令文件桥与控制桥

daemon 通过两个独立的扫描定时器（`WEMIND_TASK_SCAN_MS`，默认 1s，**不挂在 poller 上**避免被 25s 长轮询阻塞）分别扫描两个目录：

| 目录                   | 方向                                                                                | 用途                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `task-inbox/*.json`    | **双向**（命令在 `task-inbox/`，答复在 `task-out/<id>.json`：`{id, at, ok, text}`） | 本地终端派发/回复/结束任务 → `dispatch`/`reply`/`stop`；答复要等起进程有结果才写，所以 `wemind task` 的等待上限是 30s |
| `control-inbox/*.json` | **双向**（daemon 写 `control-out/<id>.json` 应答）                                  | 热切换大脑、会话命令、交接 —— CLI 要**当场知道成没成**；任务命令走 `task-inbox/`，不经过这里                          |

**控制桥**（`control-bridge.ts`）让 CLI 与微信**走同一段代码**：`handleControlRequest` 调的就是微信指令用的那几个函数（会话类命令以**登录者**作为 userId，即「CLI 代表机主本人」，所以不经过「仅登录者」那道微信侧的门）。要点：

- **先删后做**：daemon 先 `unlink` 请求文件再执行（崩了不会重启后被重放）；`controlBusy` 保证一次只处理一条。
- **过期不执行**：请求带 `expiresAt`（CLI 的等待截止）；daemon 扫到已过期的请求只写一条「已超时、未执行」应答，不执行。`session new` / `resume` 在 ACP 操作队列里拿到执行权后还会再查一次截止——排队期间 CLI 可能已经放弃。
- **与微信回合串行**：`askBrain` / `newSession` / `resumeSession` 在 `acp-brain.ts` 里共用一条操作队列，控制桥与微信回合不会同时碰同一个 ACP 进程；切脑的 drain 也把排队中的操作算在内。
- **应答即答复**：`{ id, at, ok, text }`，`ok = !text.startsWith("❌")`；CLI 端 `ok=false` 时置退出码 1，脚本能判成败。超时（默认 30s，`WEMIND_CONTROL_TIMEOUT_MS`）如实报「没等到回复」；`brain.switch` / `brain.handoff` 按各自的长耗时放宽（见 `controlTimeoutMs`）；`session.unpause` 是登录后的尽力而为（上限 3s），旧 daemon 不认识它也不会卡住登录。
- **应答生命周期**：CLI 读到应答即删；daemon 每秒扫描时清掉超过 1 小时没人读的旧应答（CLI 崩溃/放弃留下的），长期运行不会无限堆积。
- **`.bridge` 凭据**：daemon 启动时清空两个桥目录并写 `control-out/.bridge`（内容 = 自己的 pid）。CLI 据此判断对方是不是「认识桥的版本」——详见 [7. 远程任务 Worker](07-远程任务-Worker.md) §7.5。
- **安全边界**：请求字段只有 `target`（agent 名）/`ref`/`name`/`page`/`expiresAt`，**没有 `bin`/`args`/`shell` 的位置**（`parseControlRequest` 是唯一入口校验）。请求/应答 id 只允许 `[A-Za-z0-9._-]`（不含 `..`/盘符）——`control-out/<id>.json` 与 `task-out/<id>.json` 都由它拼成，不校验就能借 `../` 覆盖账号数据。配置写入的键路径同理走 `parseConfigPath()`：`__proto__` / `constructor` / `prototype` 一律拒绝（防原型污染）；`takeOpt()` 拒绝空值/缺值/下一个是 `--flag`；`config agent edit` 不给不存在的非 JSON/JSONC 文件预建 `{}`（如 `~/.codex/config.toml` 明确报错）。
- 启动时 `clearTaskDirs()` **同时清空 `task-inbox/` 与 `task-out/`**：作废重启前残留命令（防重放），也清掉没人读的旧答复。

---

接下来：[6. ACP 大脑与副本](06-ACP-大脑与副本.md) 详解常驻大脑如何工作。
