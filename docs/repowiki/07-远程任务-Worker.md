# 7. 远程任务 Worker

> 上一页：[6. ACP 大脑与副本](06-ACP-大脑与副本.md) ｜ 下一页：[8. 数据存储与多账号](08-数据存储与多账号.md)
>
> **最后核对**：2026-12-19

除了「对话大脑」，daemon 还能把**漫长任务**交给**受控的 ACP worker 进程**跑。你在电脑上派发任务后离开，它在「需要你决策」（列方案让你选）或「中断」时把情况推到微信，你回一句就能让它续跑。这就是**远程 human-in-the-loop（人在回路）**。

1.2.0 起任务侧从「单任务单进程」升级为**多任务 + 进程池**：每条任务一条独立 ACP 连接，agent 在派发时决定（`任务 <agent 名>：正文`），进程常驻复用、空闲回收，任务中断后**重启可续跑**。

## 7.1 设计动机与方案选型

**场景**：在电脑上跑一个很耗时的任务，希望在微信里随时查看进展、下达指令。

**关键约束**：用户手动开的交互式 agent 窗口**无法被外部控制**（stdin 被终端占用）。所以要可控，任务就得跑在一个「受控进程」里。

三种方案对比：

| 方案  | 做法                                 | 评价                                                  |
| ----- | ------------------------------------ | ----------------------------------------------------- |
| A     | 任务跑在对话大脑里（brain 自己干活） | 简单，但重活阻塞对话、无法多任务（方案 C 的退化版）   |
| B     | 文件状态/命令桥                      | 适合任务在无 ACP 能力的环境跑，但需任务侧改造、非实时 |
| **C** | **独立受控 ACP worker 进程**         | 双向、实时、多轮、可重连、可多 worker（**已采用**）   |

**为什么用 ACP**：ACP 天生为「外部程序控制 agent」设计，`session/prompt` 下发指令、`session/update` 实时回传、`session/load`（或 `resume`）断线续传。worker 本质就是把对话大脑那套 ACP 客户端能力复用到「第二个及以后的 agent 进程」上；**它同样受 agent 能力差异影响**（见 §6.6）。

## 7.2 核心模型：一条任务 = 一个独立的多轮对话 agent

把每条 worker 看成独立的、跑在任务目录里的多轮对话 agent；它与对话大脑（以及彼此）是互不干扰的 ACP 进程：

```
派发任务  = 给该 worker 发第 1 个 prompt（任务描述）
一轮结束  = 这一轮 ACP 响应完成 → 把本轮输出推微信
微信回复  = 给它发下一个 prompt（回话）→ 又一轮 → 再推送 …
任务中断  = 进程退出/超时 → 推微信告警，任务停在「等你回复」（下一轮重建进程并恢复上下文）；
            daemon 重启/provider 报错/续跑接不上 → 任务标「待继续」→ 用户回 `#n 继续` →
            session/load（或 resume）恢复后续跑；接不上则如实说明
```

关键洞察：`askWorker(prompt)`「发一个 prompt、等这一轮结束、返回拼接文本」恰好就是「一轮」的天然单元。ACP 模式下 agent 每响应完一轮就明确进入「等待下一条指令」状态，daemon 一清二楚，无需抓屏猜测。

**为什么是进程池而不是「一条任务一个临时进程」**：ACP agent 的冷启动要几秒到几十秒（`initialize` + `session/new` + 副本准备），任务往往是「派发 → 等很久 → 来回几轮」的节奏。进程跑完即杀会让每一轮都付一次冷启动；常驻复用则把成本摊到第一次。代价是内存，用**并发上限 + 空闲上限 + 空闲回收**三把闸控制（见 §7.3、§7.8）。

## 7.3 组件构成

```mermaid
graph TD
    subgraph daemon
        WL["fastLoop（瞬时路由）"]
        TM["task-runtime.ts<br/>任务表 + 后台循环"]
     TA["task-adapter.ts<br/>回合内核适配"]
     TM --> TA
        POOL["worker-pool.ts<br/>进程池（复用/回收/上限）"]
        WA["worker-acp.ts<br/>class WorkerConn（每实例一条连接）"]
        SB["mcp-worker.ts<br/>direct 真实配置 / WORKER_HOME 副本"]
    end
    W1["worker agent 进程（任务 1）"]
    W2["worker agent 进程（任务 2）"]
    WL -->|dispatch/inject/stop| TM
    TM -->|acquire/release| POOL
    POOL -->|createConn| WA
    WA <-->|JSON-RPC over stdio| W1
    WA <-->|JSON-RPC over stdio| W2
    SB -.准备副本.-> W1
    SB -.准备副本.-> W2
```

### task-runtime.ts / task-adapter.ts —— 任务表与 worker 回合（多任务）

维护 `Map<编号, Task>`，每条任务：

```ts
Task = {
  编号: number;            // 按用户单调递增、不复用、跨重启不归零
  userId: string;          // 归属人（多用户编号互不相撞）
  agent: string;           // agent 名（派发时定；默认 = 默认任务大脑）
  status: "pending" | "running" | "waiting" | "interrupted";
  conn: WorkerConn | null; // 进程池里那条连接
  sessionKey: string;      // `<agent>:task-<编号>@<userId>`
  turns: number; startedAt: number; lastOutput: string; cwd?: string;
  usage?: { used: number; size: number; at: number }; // 最近一轮 agent 自报的上下文用量
}
```

`usage` 来自 ACP 的 `usage_update`（按会话记在 `WorkerConn`，回合结束由 task-manager 写回）：只有 agent 自报才有值，且是「上一轮结束时」的数；不报就是没有，列表显示「—」。微信「任务列表」与 CLI `task-list` 在「最近结果」后展示这一列（`45k/200k`，≥1M 用 M）。

```mermaid
stateDiagram-v2
    [*] --> pending: brain 派发（10 秒拒绝窗）
    [*] --> running: 用户/本地 CLI 派发
    pending --> running: 窗口结束
    pending --> idle: 用户回「拒绝」/结束任务
    pending --> idle: daemon 重启（从未启动，直接丢弃）
    running --> waiting: askWorker 返回（推送本轮输出）
    running --> waiting: askWorker 抛错（推送中断提示）
    running --> interrupted: 抛错是模型/账号侧问题（providerIssue）→ 直接中断，不抢消息
    waiting --> running: injectTask（回话 / `#n 继续`）
    waiting --> idle: stopTask
    running --> idle: stopTask
    idle --> interrupted: daemon 重启（任务表读回）
    interrupted --> running: 回 `#n 继续` → 拉进程 + load/resume 续跑
```

- `pending`：brain 派发后 10 秒内、worker 尚未启动；回「拒绝」即取消，超时自动转 `running`。只存在于内存/`tasks.json`，daemon 重启时直接丢弃。
- `running`：正跑一轮。此时该用户来消息：若 agent 自报支持 steering 且消息没有附件，`injectTask` 先经 `WorkerConn.steer()` 调 `_session/steering` 插进当前回合（`delivery="steered"`，不推「已记下」）；`promptRequired` / `failed` / `unsupported` / `idle` / `no-session` 或带图片时回落到 `pendingInjects`，按序排队（**一条不丢**，不是只留最近一条），答复「已记下，等这步跑完处理」。同一任务的投递用 `injectChains` 串行，避免并发插话/入队乱序。
- `waiting`：等用户回话。收到即转 `running`；若有暂存的 `pendingInjects`，按顺序合并成下一轮前缀一次处理。
- `interrupted`：**不在 liveTasks 里**——daemon 重启后的遗留任务，或一轮失败于模型/账号侧问题（`providerIssue()`：余额/额度、密钥鉴权、计费、模型不存在）。续跑要用户显式回 `#n 继续`（或「全部继续」；§7.4「重启后续跑」）。
- `runTask` 是后台异步循环：`conn.ask()` → 推送 `🤖【任务】<输出>` → typing 保活（每 5s）→ 等用户回话 → 续跑。**绝不在消息循环里 await 它**，否则长任务会阻塞 poller 入队（含用户回话）。

**brain 主动派活（2026-12-01）**：brain 的 ACP 会话自动挂 `wemind_control`（`WEMIND_CONTROL_BRAIN=0` 关闭），工具 `wemind_task_dispatch` 在 brain 回合内先建 10 秒 `pending`，返回 `MUST_SEND_VERBATIM` 标记下方那段；brain 把它作为最终回复发出后，daemon 才启动拒绝窗。用户回「拒绝」走快车道取消、不占收件人。同一回合派多条时每条各自保留窗口，`拒绝` 只取消最后一条；超时才启动 worker。`wechat-settings.json` 的 `delegation:"off"` 只关 brain 自动派发；本地 CLI 派发不受影响；外部 MCP 客户端与 worker 目前不能派发。**通知只发一条**：daemon 不在派发时直接发，brain 的最终回复是唯一出口；不要再加事后抑制。任务结果头部固定为 `🤖【任务 #N】` 并另起一行，避免 worker 正文的 Markdown `#` 被误读成任务编号；pi worker 的 `## Skills`/`## Extensions` 前缀由 `stripWorkerContextEcho()` 剥掉。

**无编号消息的归属（2026-11-02 改）**：**默认给对话大脑**。`waiting` 不再接管任意无前缀消息（真机踩过：任务出完结果还躺在 waiting，把用户找大脑的消息吞掉）。裸「继续 / 接着跑 / continue」这类短句**不再交给任务**（2026-12-09 收缩）：它只恢复连发上限暂停的进度，其余情况交给大脑；续跑用 `#<编号> 继续` 或「全部继续」。任务追问用 `#<编号> 正文`（收件人模式下的无前缀文字也行）；**`任务：` / `>` 自 2026-11-17 起一律新建任务、不再追加**，所以「接着某条说」只剩这两条显式通道。此前它兼任「有活跃任务就发给它」，而活跃与否是用户看不见的状态（`waiting` 也算活跃），同一句话时而新建时而被旧任务吞掉，改成一律新建；并行发生时回执里会带上「#N 还在跑，两条并行；要接着它说就发「#N 正文」」的教学句（`parallelTaskHint()`）。`injectTask` 不指定编号时的内部顺序仍是「唯一 waiting → 唯一 live → 0 活跃且 1 条 interrupted → 否则编号清单」，现在只服务于 `#<编号> 正文` 之外的内部调用与无前缀文字入口。**任务输入不再限于纯文本（2026-11-16 起）**：把任务设为**收件人**（`#2`、`发给任务 2`，或常驻的 `默认收件人 #2`；`任务：`/`#2 正文`/`继续` 都不会自动设置）后，不带前缀的文字、图片、文件、视频、无转写语音都交给它。附件分档：**临时档**（`#2`）的附件先入待投递队列，下一句文字或 `好了`/`就这样` 时一起提交（提交前等队列安静 700ms 并批，`WEMIND_MEDIA_FLUSH_DEBOUNCE_MS`，0 = 关闭，总上限 3s）；**常驻档**（`默认收件人 #2`）与大脑一致——收到附件直接随本条消息交给任务，不攒、不发「已收到附件」提示。临时档 3 分钟无活动（`WEMIND_MEDIA_RECIPIENT_TTL_MS`）滑动超时自动退出，`回到大脑` 主动退出，`问大脑：…` 只逃逸一句。收件人两档（2026-12-07）：`#2` 是临时档，`默认收件人 #2`（`/to 2`，不超时，`默认收件人 大脑` 收回）是常驻档；临时档到期/被 `默认收件人` 覆盖时按「临时 → 常驻 → 大脑」回落，任务消失时 `clearPointingTo()` 清对应档位并回执。附件投递成功与否看 `injectTask` 的 `onOutcome`（`task-manager.ts`）。返回值里既有错误也有「⏳ 正在按 #N 号任务续跑」这类人话回执，**不能拿「返回值非空」当失败**；续跑这种正常回执记 `media-route: deliver to #N note:` 并照常续期收件人 TTL，只有真的没交出去才记 `failed` 并清指针。没有收件人时，带附件（图片/语音/文件/视频）的消息仍一律交给对话大脑（`isFastLane(text, facts, attachmentCount)` 与 `shouldResumeInBrainQueue(text, mediaCount, …)` 都会拒绝）。

**任务级指定 agent**：`任务 <agent 名>：正文`（冒号前必须是**已知 agent 名**，且整串锚定）永远**派发新任务**，不往在跑的任务里塞；冒号前不是 agent 名时**不当成指定 agent**。`任务 明天：去买菜` 整句仍是正文，照旧派给任务侧（想只跟大脑说话用「问大脑 …」）；`任务`/`任务：`（不带 agent 名）同样**一律新建任务**（2026-11-17 起，此前是「已有任务就发给它」），并行发生时回执会提示怎么接着旧任务说。指定的 agent **只对这条任务生效**，不会改变「默认任务大脑」（要改默认用 `切换任务大脑` / CLI `--worker`）。**派发回执一律带编号**（2026-11-18 起）：`✅ 已派发任务 #N（agent 执行）。你可以继续和大脑对话，需要你决策或中断时我会主动找你；看进展发「任务列表」。` 另起一行给「回这条任务发「#N 正文」，想连续发消息先发「#N」设为收件人，结束发「结束任务 N」」（若 #N 已是当前收件人，这句改成「直接发正文就行」，见 `taskHints()`）。——早期的「单任务免编号」版本（`✅ 已派给工作机执行…`）已删除：编号不复位，必须让用户看到 `#N`；派发**不会**自动设收件人，回执里明确说「可以继续和大脑对话」并给出追加/设收件人/结束的写法。

**默认任务大脑（本次运行内一直生效）**：`worker.agent ?? agent`（配置文件里的 `worker` 段优先，否则跟对话大脑同一个）。微信 `切换任务大脑 [名]` / `/ai task`、CLI `wemind brain switch <agent 名> --worker` 可在**进程内**改它，**不写 `brain.json`**（重启回到配置值，答复里写明）；若已有空闲进程属于别的 agent，会被重启以保证后续任务用新 agent。

依赖注入（不直接碰发送层/文件，保持可测）：`boot` 创建 `TaskRuntime` 并传入 `DeliveryService`/`HistoryPort`、`push`（推送文本）、`typing`（发打字状态）、`stateSink`（写入磁盘 `task-state.json`）等回调；单测走 `task-manager.ts` 的兼容单例。

### worker-pool.ts —— 进程池

策略与 IO 分离：`planAcquire(poolState, agent, limits, now)` / `planReap(...)` / `planSweep(...)` 是**纯函数**（单独测），`acquire/release/drop/sweep/killAll/killIdle/poolSummary` 负责 IO。`planSweep` 只收「空闲且已死」的空壳；**busy 的死连接保留**。任务可能还会在原连接里复活进程，池里若先删了 entry，复活进程就脱离池管理（`release` 找不到它、pid 记录也写不了），由 `release`/`drop` 在任务结束时摘除。

取用顺序：**同 agent 的空闲命中** → **回收最旧空闲腾位** → spawn。三把闸：

| 闸         | 变量                    | 默认             | 行为                             |
| ---------- | ----------------------- | ---------------- | -------------------------------- |
| 并发任务数 | `WEMIND_MAX_WORKERS`    | 3                | 超出时派发被拒并提示（不是排队） |
| 空闲进程数 | `WEMIND_IDLE_MAX`       | 2                | 保留的池中空闲进程上限           |
| 空闲回收   | `WEMIND_WORKER_REAP_MS` | 1800000（30min） | 空闲超时后杀掉该进程             |

> **命名坑**：空闲**进程**回收是 `WEMIND_WORKER_REAP_MS`；`WEMIND_WORKER_IDLE_MS` 是「单轮 prompt 空闲超时」。同名两义必然踩，所以没复用。
>
> 任务进入**等你回复**时就把连接还回池里（`task-manager.ts`：`waiting` → `release(conn)`），不再占并发名额；这条连接算空闲，超过 `WEMIND_WORKER_REAP_MS` 或空闲数超 `WEMIND_IDLE_MAX` 会被回收，你回话时重新取连接、按任务键恢复会话。结束**等你回复**的任务不会杀进程（连接早已还池）；结束**正在跑**的那条只能力杀——ACP 回合没法优雅取消（`drop(conn)`）。只有 `wemind stop` / daemon 进程退出才 `killAll()` 杀光整池（Windows 上子进程不会随父进程退出，漏掉就是一堆孤儿 agent 进程）。
>
> **2026-11-15 补注（连接回收的容错）**：`WorkerConn.dropSession()` 整段 try/catch（清 `session-cwd.json` 写盘失败只 WARN），`task-manager.ts` 两处收尾都写成 `try { conn.dropSession(...) } finally { release(conn) / drop(conn); t.conn = undefined }`。此前 `deleteSessionCwd()` 抛错会跳过 `release`/`drop`，把池连接慢慢耗光，且「正在跑的任务」没被力杀。回归用例见 `task-manager.test.ts` 的「结束任务时的收尾容错」。

### worker-acp.ts —— 独立 ACP 客户端（已类化）

`class WorkerConn`：每实例自己的 `child` / `sessionId` / `cwd` / `pid` 记录 / 进度回调，`createConn(ag, onSpawn)` 建一条连接。**模块级全局状态已全部下沉**。这是多任务并行的前提（在此之前 `child`/`taskSessions`/`pendingCwd` 都是模块级，物理上只能有一个 worker）。

每个任务会话首轮注入一次系统提示：说明发图/发文件/发视频方式，以及 `shared/update-rule.ts` 生成的 WeMind 更新规则（源码用 `rebuild`、npm 全局安装用 `upgrade`，不要手工杀当前进程或直接构建覆盖 `dist`；CLI 前缀按实际运行方式显示）。之后同一会话轮次不重复；`pool-spawn.test.ts` 验证首轮有、次轮无。同一会话还会在首轮（或任务 cwd 变化时）注入一次记忆卡（`memory/inject.ts` 的 `buildMemoryCard()`），失败不影响任务；关闭 `memory` 总开关后不再注入。

`WorkerConn` 与大脑共用 `acp/protocol/steering.ts`：`initialize` 时按 `_meta.steering.supported` 记 `steeringCapable`，`isTurnInFlight()` 判断当前是否在跑回合，`steer(text, key)` 调 `_session/steering` 返回 `injected` / `promptRequired` / `failed` / `unsupported` / `idle` / `no-session`；`kill()` 重置能力标记。任务侧只插文字，带附件或能力不支持时由 `task-manager.ts` 回落 `pendingInjects`，下一轮通过 `ask()` 续跑。

与 brain 侧的差异：

| 项        | brain                                                                                                            | worker                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 进程      | 1 个（槽位里的当前大脑）                                                                                         | **N 个**（池，各自一条任务）                                                                              |
| 会话      | 每用户一 session                                                                                                 | 每任务一 session（键 `<agent>:task-<编号>@<userId>`）                                                     |
| 持久化    | `brain-sessions.json`（键 `<agent>:userId`）                                                                     | `worker-sessions.json`（键 `<agent>:task-<编号>@<userId>`）                                               |
| cwd       | 账号 `workspace/brain`（或 `session-cwd.json` 记录；恢复时用 `usableSessionCwd()` 校验 UNC/不存在/非目录并回落） | **任务工作目录**：`--cwd` > `WEMIND_WORKER_CWD` > `<账号>/workspace/worker`                               |
| 配置 home | 默认 `direct` 直接用真实 home（`managed` 才是 `BRAIN_HOME`；managed 下 brain 默认空 MCP）                        | 默认 `direct` 直接用真实 home（`managed` 才是 `WORKER_HOME`；WeMind 生成的 worker 集为真实全量除 wechat） |
| 控制面    | ACP 会话自动挂 `wemind_control`，可列任务、看详情、派发、补话、结束                                              | 同样自动挂 `wemind_control`，但只保留列任务、看详情、补话；派发/结束工具不下发                            |
| 超时      | idle 120s / 首帧 25s（有在途工具时按它声明的 timeout 放宽；满 15min 只提醒）                                     | idle 180s / 首帧 30s（更宽松，同样按在途工具放宽；满 90min 只提醒，不杀）                                 |

子进程 cwd 在 spawn 时固定，**且 cwd 是连接身份的一部分**（`connKey = agent 身份 + 实际生效 cwd`）：换 `--cwd` 会起新进程，绝不会复用停在上一个项目里的旧进程。中断恢复靠 `reset()` 后下次 `ensureSession` 走 `session/load`（不支持时 `session/resume`）。

与 brain 共用 `acp-connection.ts` 的行为：连接断开时两边都用 `failPending()` 统一拒绝在途请求；**pi 的启动摘要同样被丢弃**——`session/new` 成功后按 `_meta.piAcp.startupInfo` 记下来，首条 chunk 整段或前缀命中就删掉，`kill()` 走 `clearAcpTurn(..., host)` 清记录；两边都**没有单轮总时长闸**（2026-12-08 起）：跑得久只报警，不再杀进程；`session/cancel` 回 `cancelled` 时沿用原始类型。

spawn 失败（cwd 不存在/权限不足）时，`WorkerConn` 把 `error` 事件的真实原因带进 pending 请求的拒绝信息（`进程启动失败：spawn … ENOENT`），不再被笼统的 `worker conn killed` 覆盖，也不会误贴「args 漏了 acp」的提示。

### worker 配置

默认 `homeMode=direct`：`ensureWorkerHome()` 不写任何文件，Agent 直接用真实配置目录（`claude-code` / `cline` / `qoder` / Codex 分别用 `~/.claude` / `~/.cline` / `~/.qoder` / `~/.codex`）。`managed` 模式才使用 `WORKER_HOME`（默认 `<数据目录>/worker-home`），并走 `syncSettings` / `linkRealKnowledge` 的选择性继承。与 brain **策略相反**：worker 是无人值守的任务执行机，`managed` 下默认加载 catalog 的**全量 MCP**（仅排除 `wechat` 防它把消息发回自己，外加 `WEMIND_WORKER_MCP_EXCLUDE`，跳过 `disabled:true` 的）。因为没人在旁边逐个加载工具，任务需要开箱即用的完整能力；`direct` 由 Agent 自己加载真实配置，WeMind 不重发 catalog。`managed` 下 overlay 的 `mcp.disable` / `mcp.extra` 生效；`direct` 下只有 `acpMcpServers` 的 Agent 能收到 `mcp.extra`，文件式 Agent 由自己读配置。写入磁盘方式按 agent：`managed` 下文件式 MCP（含 Copilot 的 `mcp-config.json`）由 `applyWorkerCopy` 写副本配置文件；`mcpDelivery: "acp"` 的 agent（DSH / Claude Code / Codex）不写文件，由 `workerMcpServers()` 转成 ACP 声明随 `session/new|resume` 下发（仍排除 `wechat`）。DSH 的 profile 副本在 `syncProfilePatch` 时先剥离全部 MCP 条目，避免与 ACP 注入重复。预设的 `settingsDefaults`（如 pi 的 `quietStartup: true`）只补缺失键、用户显式设过就保留。

配置按**这条任务的 agent** 准备：daemon 启动时只按默认任务大脑备一次；`worker-pool.ts` 的 `acquire` 在复用/起进程前会再调 `ensureWorkerHome(ag)`，否则派到别的 agent（如 `--agent pi`）时它自己的 settings/凭据/MCP 还没进副本，agent 会拿空配置跑。准备失败不会带着旧配置起进程：`ensureWorkerHome` 抛错时 `acquire` 返回失败，任务直接报「准备 worker 配置失败（agent）：…」。`direct` 下不写 MCP/settings；`managed` 副本里的 `wechat` 条目会先被剔除。

> **同 agent 并发 = 两个终端在同一个配置目录里跑**：不同 agent 各有 `configSubdir`（天然隔离），但同一 agent 的两条任务共用同一个副本/真实 home（2026-10-29 一轮样本未见互踩，长期风险仍在）。
>
> worker 副本的 `syncSettings` 与 brain 有少量重复（刻意复制以隔离演进）；记忆/技能继承已抽到 `inherit.ts` 共用（含换 agent 时清掉上一个 agent 的 `skills`/`AGENTS.md`）。

## 7.4 微信入口：消息路由

worker 的微信侧路由在 `fastLoop` 的任务分支（详见 [5. daemon](05-daemon.md#消息路由)）。指令集：

| 你发的消息                                                                                                                                   | 去向                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `任务：xxx` / `>xxx`                                                                                                                         | 明确发 worker：**一律新建**一条任务（2026-11-17 改，此前是「有活跃任务就追加」）；已有任务还在跑就并行，回执会说明                                                                                                                                                                                                                                                                                                       |
| `任务 <agent 名>：xxx`                                                                                                                       | 用指定 agent **新开**一条任务（冒号前必须是不带空格的已知 agent 名；只影响这一条，不改默认任务大脑）                                                                                                                                                                                                                                                                                                                     |
| `#2 正文` / `/reply 2 正文`                                                                                                                  | 把话发给**第 2 条**任务（多任务并存时用它指定编号）；只回话，不自动设收件人                                                                                                                                                                                                                                                                                                                                              |
| `#2` / `发给任务 2`                                                                                                                          | 只把第 2 条任务设为**收件人**：之后的文字、图片、文件都交给它                                                                                                                                                                                                                                                                                                                                                            |
| `最近结果 3` / `最近结果 #3` / `任务结果 3` / `结果 #3` / `/latest 3`                                                                        | 回显第 3 条任务的**完整最近结果**（任务列表那格只是 80 字单行摘要，这次不截断）；超过 `WECHAT_REPLY_FILE_THRESHOLD`（默认 7500 字节）就落成 .md 文件发；`lastOutput` 落盘本身从不裁剪，截断只发生在展示层（2026-12-11）                                                                                                                                                                                                  |
| `任务列表` / `/tasks`                                                                                                                        | markdown 表格：`#编号` / 状态（带图标）/ 最近结果 / agent / 轮次 / 时长（手机上表格可横向滑动）                                                                                                                                                                                                                                                                                                                          |
| `停止任务` / `停止任务 2` / `停止2` / `停止 2` / `停止 #53` / `停止任务 1,3`（或 `2-5`，`#` 和全角也认）/ `全部停止` / `/stop [编号…\|全部]` | **只叫停这一轮**：abort 本轮的停止信号，`acp-connection.ts` 当刻发一帧 ACP `session/cancel` 并就地判停（**不等 agent 回 `cancelled`**，pi-acp 实测 21–26 秒才收手），不重建进程、不清会话、不删记录；回到「等你回复」后直接发消息就能接着干。裸 `停止/停下/中断` 停大脑那一轮；带编号才是后台任务；不带编号的 `/stop` 与 `停止任务` 停**当前收件人**（没设收件人就是大脑）。停止不改收件人，也不清暂存附件（2026-12-11） |
| `结束任务` / `结束全部任务` / `全部结束` / `结束任务 2` / `结束任务 1,3`（或 `2-5`，全角也认）/ `/task-end [编号…\|全部]`                    | 结束任务（「等你回复」的连接早已还池、不杀进程；「正在跑」的力杀；被等的回话会被丢弃）；**不带编号结束全部时，连「待继续 / 待电脑继续」的记录一起清掉**（2026-11-17；待电脑继续记录在还有运行任务时也会清）；多条结束时逐条走同一逻辑（2026-12-06）。命令行：`wemind task-stop` 是「停止」、`wemind task-end` 是「结束」（2026-12-11）                                                                                   |
| `全部继续` / `继续全部` / `/resume all`                                                                                                      | 把「待继续」的任务**全部恢复运行（同时跑，互不等待）**                                                                                                                                                                                                                                                                                                                                                                   |
| `问大脑 xxx` / `给大脑：xxx` / `大脑：xxx` / `brain: xxx`                                                                                    | 一次性发对话大脑（worker 正等你时也能临时插话；不退出收件人）                                                                                                                                                                                                                                                                                                                                                            |
| `回到大脑` / `/to-brain`                                                                                                                     | 退出收件人模式，之后的文字和附件重新交给对话大脑                                                                                                                                                                                                                                                                                                                                                                         |
| 任何无前缀消息（含 worker 刚问你后）                                                                                                         | **默认走对话大脑**——任务不接管（例外：设了收件人时交给它；裸「继续」不续跑任务）                                                                                                                                                                                                                                                                                                                                         |

**结束任务的结果判断**：`task-manager.ts` 的 `stopTask` 通过 `onOutcome` 回调返回结构化成功/失败；`🛑` / `🧹` 仍用于用户可见回执，但控制 MCP 不再靠文案前缀判断 `isError`。`dispatchTask` 同样通过 `onOutcome` 返回派发结果。

行为约定：

- **worker 不支持图片时的降级（2026-11-16）**：本轮随附件带上的图片由 `acp/prompt-media.ts` 的 `applyMediaToPrompt()` 统一组装——agent 定义里 `images: false`（当前内置的是 `deepseek`、`cline`）时不会推 ACP image 块，而是换成一句「这台 worker 不支持图片输入…」的说明，并在日志里留 `… 不支持图片输入，N 张图已改成文字说明（task=<key>）`；既不静默丢图，也能事后核对是降级还是下载失败。
- **收件人模式（2026-11-16）**：`MediaRoute`（`daemon/media-route.ts`，内存态、按发送者隔离）保存「收件人 + 待投递队列」。非文本附件在**临时档**先入队（首批回执 `📎 已把收到的附件交给 #N…`），下一句文字 / `好了` / `就这样` 时 `prepareInboundMedia()` 下载解密，图片以 ACP image 块、文件/视频/语音以本地路径说明并入同一个 `injectTask(..., {images})` 回合；worker agent 不支持图片时 `applyMediaToPrompt()` 给一句明确说明，不臆测内容。**常驻档**（`默认收件人 #N`）不攒附件：收到附件直接随本条消息交给任务（与大脑一致），不入待投递队列也不发进入回执。粘性保留到滑动 TTL（默认 3 分钟）到期，到期把队列里的附件补交回去再回执取消。**换收件人时先交旧账**：`MediaRoute.swapRecipient()` 在指针要指向另一条任务且队列还有附件时返回旧批次，`armAndFlush()` 先把它提交给原任务并回执，再切换——不会把给 #5 的图错投给 #7，也不会静默丢弃。命令与 `问大脑：…` 逃逸永远优先：即使带着附件也不入待投递队列（走回原路径），不会吞掉指令。

- **任务列表排版（2026-11-18 定型）**：微信与 CLI 两种渲染，共用同一份「状态 → 图标/中文、时长、最近结果截断」逻辑（`tasks/task-table.ts`）。
  - **微信（`renderTaskList()`）**：**markdown 表格**——列序按「最想先看到什么」排：`#编号` / 状态（`▶️ 运行中` / `💬 等你回复` / `⏸️ 待继续`，图标在状态单元格里）/ **最近结果**（压成单行、截断 80 字；没有输出的显示 `—`）/ agent / 轮次 / 时长，标题带待继续计数 `📋 任务（6 条 · 3 个待继续）`。最近结果排第三列而不是表下：真机确认微信渲染表格可左右滑动，不怕撑宽，换来「一条任务一行」且关键信息不用滑。**微信能渲染 markdown 表格**（实测确认；此前「不渲染」的结论是错的），但单元格里的 `|` 会破表、反引号会把整行吞掉，统一过 `cell()`。空行仍会被压掉，结构靠表格承载。
  - **CLI（`wemind task-list`）**：终端**不渲染 markdown**，直接打 `| a | b |` 只会看到一堆管道符，所以 `renderTaskTable()` 自己算列宽画表——`│` 分隔、`─`/`┼` 画表头线，按**显示宽度**补齐（CJK 与 emoji 算 2 列，`⏸️`＝基字符 + 变体选择符算 2 列，用 `String.length` 会算错），最近结果按宽度截断加 `…`。状态列只写中文不写图标：`▶️`/`⏸️` 在部分终端宽度是 1 也可能是 2，一格错整行就歪。`task-status` 有任务表时复用同一张表，表空才退回 `task-state.json`。
- **表下那句状态说明（2026-11-18 校正）**：只给三件事——`发「#N 继续」接着运行`、`想全部继续就发「全部继续」`、`不要的用「结束任务 <编号>」清掉`。**不要写「先用 `#N` 看它最近在做什么」**：裸 `#N` 的语义是设收件人（`task.recipient`），不查任何东西；近况本来就在表格里「最近结果」那一列，这种指引只会把人莫名带进收件人模式。

- **结果里可以回传图片/文件/视频（2026-12 改为控制 MCP）**：worker 通过 `wemind_attach_file` 把本地/相对路径/`file://`/`http(s)` 媒体暂存到当前任务回合；回合结束由 `DeliveryService.sendReplyMedia(..., staged)` 发出。最终结果文本里的 `![](…)`、`[附件](…)` 等旧链接写法不再解析。绑定用 ACP 会话头任务号；配置型 worker 必须显式传 `from_task_id`，任务必须属于当前 owner 且有活跃回合。每张图片/文件占一条连发额度；敏感文件被拦时记入待拍队（回复「允许敏感文件」补发）；本地图片 25MB、本地文件/视频 200MB；远程图片 25MB、远程文件/视频默认 200MB（`WECHAT_OUTBOUND_URL_MAX_MB`，120s 超时、3 跳、内存）。首轮提示按 `controlToolsAvailability()` 注入（`hintedSessions` 记 `sessionId → 状态`，变化时补发）。同一用户的多条任务推送按顺序串行发出。

- **worker 不再默认接管无前缀消息**（2026-11-02 起）：任何普通消息都走大脑；回任务用 `#编号 正文`（`>` 是明确发给任务的短前缀，无任务时会新开一条）。每条任务结果/中断推送末尾会带一行当前编号的写法；这句按实际收件人现状生成（2026-12-07 起，`recipientNote()`）：没有收件人才是「不带前缀的消息发给大脑」；设了临时档会写「现在发给 #N（临时，闲置 N 秒会超时）」及到期回落；收件人是别的任务时写「现在发给 #N（临时/默认收件人）」并说明归哪条。本任务已是生效收件人时不写归属，只补去大脑的两条路（`问大脑：…` / `回到大脑`）。写死这句会在用户设了收件人后变成假消息（就是他的消息其实都进了那条任务）。
- **任何一轮失败都转「待继续」**（2026-12-08 起）：非账号侧的失败（工具报错、超时、限流）不再落回 `waiting` 假装「等你回复」，同样标 `interrupted`——状态如实反映这轮没跑完，续跑由用户显式发 `#n 继续`。
- **模型/账号侧出错的任务转「待继续」**（1.2.0）：一轮失败且错误文本是 provider 那类（余额/额度不足、密钥鉴权、计费、模型不存在）时，任务**直接转「待继续」**（状态如实反映这轮没跑完）；修好账号后回 `#n 继续` 续跑（解析层按 `#<编号> 正文` 分流；`looksLikeResume()` 已删）。**限流（429/rate limit/overloaded）优先判为「不算」**，仍停在「等你回复」（等一会儿重试就会好）——判据里限流分支在账号关键字之前，否则 Google 的按分钟 429（原文「Quota exceeded … requests per minute」）会被误判成额度问题。判据是关键字表（`providerIssue()`，错误措辞来自各 agent 的 provider、不统一），**认不出的一律按老规矩停在「等你回复」**——宁可多误判一次，也不把偶发失败误判成账号问题。
- 单任务也不能免编号回正文，续跑同样要编号（`#N 继续`）；裸「继续」不续跑任务。任务编号**按用户单调递增、不复用**，**跨重启不归零**。
- **续跑起不来（agent 不可用 / 池满）不删记录**：新派发起不来会删掉那条任务（它从没跑过），续跑时 `acquire` 失败则退回「待继续」并把原因写进最近结果——用户是照着「修好后回 `#n 继续`」来的，删掉记录等于把编号和会话键一起丢了。
- 任务编号**按用户单调递增、不复用**（避免「任务 2」在对话里指代变化），且**跨重启不归零**（表在磁盘上）。
- worker 每轮输出带 `🤖【任务】` 标记；跑一轮期间持续「正在输入中」（不占连续发送上限）。
- 进度默认安静（只在轮次结束/中断/派发答复推文字），`WEMIND_WORKER_PROGRESS=1` 可开全程进度。
- **连发额度是按用户共享的**：N 条任务的进度 + 对话大脑的回复算同一份约 10 条额度，**谁先到先发**。任务一跑完就直接推结果，不再等大脑回合结束、也不给「最终答案」让位（2026-12-11 改；旧逻辑曾让任务推送延后到回合结束，结果被延后的那条在 daemon 重启时随内存队列一起丢了）。反向的保护是：**每个进行中的任务先占一条额度**（`runningTaskCount()`），大脑自己的上限变成「10 - 进行中任务数」，进度提示的「接近上限」暂停线也跟着提前；真要压穿时用 `Math.max(2, …)` 保底留 2 条。结果推送失败仍复用 `ret=-2` 挂起补发，队列已落盘（`pending-pushes.json`），重启不丢。扛不住就调小 `WEMIND_MAX_WORKERS`。
- **重启后旧 token 期间的推送会挂起**：daemon 重启后 `state.contextTokens` 还是上次运行的，用户下一条消息到来前推送必然 `-2 (prepare failed)`；结果推送带 `onError`，失败即挂进 `pending-push.ts` 的内存队列（每人 20 条、每轮补发最多 5 条、同一条最多补发 3 次），等该用户下一条消息带来新 token 后按序补发（见 [05 daemon](05-daemon.md) 的「重启后的旧 token 与挂起补发」）。

### 重启后续跑（1.2.0）

任务表另存一份原子写的 `tasks.json`。daemon 启动时读回：

- **不自动 spawn**（3 个 agent 一起冷启动既重、也可能复现刚崩的原因）；
- 重启时只有**正在跑（running）**的任务标为 **「待继续」**（在 `任务列表` 可见）；`waiting` 是「上一轮已完整结束」，原样保留——把它也标成待继续会让 `#n 继续` 白跑一轮（2026-12-08 真机 #51）；
- **续跑带上「上次说到哪」**：`resumeTask()` 会把该任务 `lastOutput` 的摘要（≤800 字，`recapForResume()`）拼进续跑首条指令——会话恢复带回的是历史，最后那轮的结论常常不在里面，不给它就得从头猜；没有输出时这段整段省略。
- 用户回 `#n 继续` 才拉进程 + 按配置里的 `restore` 试 `session/load` → `session/resume` 续跑。

两条诚实失败必须照实说：① agent 不支持 load/resume 或该会话已被 agent 自己清理 →「这次接不上」（重试还是同一结果；要重来就「结束任务 n」后重新派一条。会话记录留着但也救不回来，**别**劝「把进展重述一遍」，重述走的还是同一条恢复路径）；② 半截回合的副作用可能已发生（改到一半的文件）→ 续跑前提示「可能有重复动作，注意核对」。表损坏 → 降级为空表，**不阻塞启动**。

**启动任务是 fire-and-forget，但异常不能漏**：派发、续跑、redrive 都是同步入口，`runTask` 不能 `await`；它的同步段（开连接、取 agent 配置）抛错不会进它自己的 try/catch，会变成 unhandledRejection。统一走 `startTask()`（`task-manager.ts`）接住并记 error，别再新加裸 `void runTask(...)`。

**「用户叫停」按时间戳判，不按布尔标志**：一条任务连续跑多轮，`stopping` 布尔只能回答「有人按过停止」，回答不了「按的是不是这一轮」——用户在本轮返回的那个窗口里按停止，已成功的一轮会被误标为「⏸ 已按你的要求停下」（拼接进 `lastOutput`，也跟着推送给用户）。改用 `turnStartedAt`（本轮 `conn.ask` 发起时刻）与 `stoppedAt`（收到停止的时刻）比大小：`stoppedAt >= turnStartedAt` 才算用户叫停；成功/失败/`isUserStop` 三条收尾路径都要清 `stoppedAt`。

> **任务回合同样进聊天记录**：每轮任务回合通过统一回合内核写入 `chat-history/chat.db`（`kind="task"`，输入/输出/工具与思考事件/收尾状态），出站结果走 `DeliveryService` 登记回执；微信里的任务消息只是即时通知，不再当唯一归档。Agent 自己的会话库不复制。
>
> **收尾顺序保住半成品**：`catch` 里先判「用户叫停 → 保住 `partial` 输出、`status:"stopped"` 收尾」，再判任务是否已不在 `tasks` 里（`break`）。反过来先 `break` 会把已经生成的内容丢成空失败。

**「继续」的含义**（2026-12-09 收缩后只剩一层半）：**裸「继续」只恢复连续发送上限的等待段**（`budgetOf.awaiting`，不入队）；**续跑「待继续」（`interrupted`）的任务一律显式寻址**——`#n 继续` 或「全部继续」。`waiting` 不在此列：它上一轮已经跑完，`#n 继续` 只是把「继续」当正文发过去。

### 恢复已结束的任务（2026-12-20）

结束任务仍然会杀进程并从 `tasks.json` 删记录；但任务回合已经写进聊天记录库（`chat.db` 的 `chat_turns`，`kind='task'`），所以可以从历史里把任务接回来。来源不是 `tasks.json`：历史保留策略清掉或用户关闭历史后，旧任务就找不回来。

- 微信发「恢复任务 `<编号>`」直接恢复；「恢复任务 `<关键词>`」或不带参数只列出候选，候选不会自动挑一条；单独发 `#编号` 仍然只是设为收件人，不触发恢复。
- 编号恢复会先校验原 agent 仍可用、从 `session-cwd.json` 取 cwd（`usableSessionCwd` 兜底），再 `acquire` 连接并 `conn.restoreSession()` 走 `session/load` 校验原会话。成功后才写回任务表：沿用原编号、`status:"waiting"`（列表显示「等你回复」）、`turns`/`summary`/`lastOutput`/`origin`/`cwd` 从历史带回，并标 `restored:true`。
- **不自动运行**：恢复成功后任务停在「等你回复」，用户下一条直接发内容即可续跑。下一条消息的隐藏背景说明改用中性文案「这条任务之前已结束，现在从历史恢复；先根据上下文确认进度，再处理下面这条消息。」，不沿用「上一轮没跑完」或「daemon 重启过」。
- 恢复失败（agent 不可用、会话接不上、池满等）不写任务表、不改原记录，如实报错。
- 候选检索在 `history/task-restore-search.ts`：按 `task_id` 聚合完整回合，排除仍在任务表里的编号；无关键词按最近结束排序并把 `LIMIT` 下推到 SQL；有关键词先用原词/双字片段在 SQL 中粗筛（含会话标题），只取最近一批候选，再按 `task_id` 聚合完整回合后打分，因此 `turns` / `startedAt` / `lastAt` / `snippet` 不会被命中回合截断；纯 `#编号` 才走精确编号，裸数字（如 `2026`）仍按关键词搜。
- 恢复是同任务单飞的：同一用户+编号并发恢复复用一次 `restoreSession` 结果；恢复失败或加载超时时连接直接 `drop` 不回进程池，且不再继续试第二个加载方法。`session-cwd.json` / `worker-sessions.json` 启动时按活跃任务 + 最近使用裁剪（默认 300 / 500 条），活跃任务不清理；写会话表时先删旧键再写，更新键的插入顺序，避免覆盖旧条目却不刷新“最近使用”。
- 本地入口：`wemind task-restore <编号|关键词> [<key|label>]`；控制 MCP：`wemind_task_restore`（`task_id?` / `query?` / `requestId?`，worker 不可见；`requestId` 走 task API 幂等）。
- 终端 `task-restore` 等待与 `expiresAt` 按 `WEMIND_WORKER_LOAD_MS×2+30s` 放宽；等不到答复时明确提示「结果未确认」并返回失败退出码 1，不报已恢复。

## 7.5 双入口：task-inbox（派活） 与 控制桥（会话/大脑）

除微信外，worker 任务还有一个**本地终端入口**，与微信并列管同一任务。适合开任务时贴长描述/指定工作目录，或专注电脑工作不想掏手机时。

### 为什么需要本地入口

- **本地派发**能指定工作目录 cwd（微信入口做不到），默认取终端当前目录，对标本地直接开 kiro 的体验；
- **不依赖微信**，纯本地也能看状态、回复、结束。

### 文件桥机制（`task-inbox/` → `task-out/` → `task-state.json`）

CLI（`wemind`）与 daemon 是两个独立进程，用轻量文件桥通信（不引入 socket/端口）：

```mermaid
graph LR
    CLI["wemind（本地终端）"]
    INBOX["task-inbox/*.json<br/>（命令收件箱）"]
    OUTBOX["task-out/&lt;id&gt;.json<br/>（命令答复）"]
    STATE["task-state.json<br/>（状态文件）"]
    DM["daemon<br/>（独立定时器 1s 扫描）"]
    TM["task-manager"]

    CLI -->|原子写命令| INBOX
    INBOX -->|扫描读取后删除| DM
    DM --> TM
    TM -->|这条命令的真实结果| OUTBOX
    OUTBOX -->|短轮询后打印| CLI
    TM -->|关键节点写状态| STATE
    STATE -->|读取展示| CLI
```

- **命令方向**：CLI 原子写（临时文件 + rename）命令文件 → daemon 定时扫描（按时间戳升序）→ 调 task-manager → 删文件。
- **答复方向**（1.2.0）：命令文件带 `ack` 答复编号，daemon 处理完写 `task-out/<id>.json {id, at, ok, text}`；CLI 短轮询后打印 `text`。**派发的答复等 `acquire` 之后才发**（达上限/起不来是那时才知道的），所以 `wemind task` 说的「已派发」是真话——在此之前它只能猜，达上限被拒会被报成「已派发任务 #2（opencode）」（上一条的编号，因为 `active` 本来就是 true）。**空 `text` 也是一种答复**（＝「已送达、无别的话」），CLI 据此立刻用自己的措辞；`ok=false` 时 CLI 打印 daemon 的文案并把退出码置 1（达上限、编号不存在等能被脚本看见）；等不到答复（老版 daemon）则退回「已发送…」并附一句说明，不把「没等到」当成功。
- **状态方向**：daemon 在派发/每轮/waiting/停止时原子写 `task-state.json` → CLI 读并显示（顶层字段复制最近一条任务，另带 `tasks` 数组，旧版 CLI 读不错）。
- daemon 启动清空 `task-inbox/` 与 `task-out/` 防重放；CLI 写命令前预检 daemon 存活（读 `daemon.pid` + **身份校验**）。
- 两侧共用 `task-inbox.ts`（目录、原子写、答复读写、清理），路径与格式只有一处定义；daemon 侧的扫描编排在 `task-inbox-runner.ts`（先删后做、坏文件丢弃、执行出错写回 ❌ ack）。

### 控制桥（`control-inbox/` → `control-out/`）

task-inbox 的命令是**异步**的（派活/回复/结束，答复只回答「这条命令收下了没有、结果如何」，任务的活本身还在 worker 里跑）。但**切换大脑、开新会话、恢复会话**这类操作必须发生在 **daemon 进程里**（进程内的 ACP 连接、当前会话记录、任务表都是它的活状态），而且 CLI 需要**当场知道成没成**（要打印成功/失败、要给非零退出码）。于是另有双向的控制桥（`control-bridge.ts`）：

```mermaid
graph LR
    CLI["wemind（本地终端）"]
    IN["control-inbox/&lt;ts&gt;-&lt;id&gt;.json"]
    OUT["control-out/&lt;id&gt;.json"]
    DM["daemon：ControlInboxRunner.scan → handleControlRequest"]
    SAME["与微信指令**同一段实现**"]

    CLI -->|写请求 + 短轮询等应答| IN
    IN --> DM
    DM --> SAME
    SAME -->|ok + text| OUT
    OUT -->|读并打印（exit code）| CLI
```

- **复用同一段代码**：`handleControlRequest` 调的就是微信指令走的那几个函数（`切换大脑` = `switchBrain`、`新会话` = `newSessionCmd`…），会话类命令以**登录者**作为 userId（CLI 代表机主本人）。
- **先删后做**：daemon 先 `unlink` 请求文件再执行（崩了不会重启后被重放）；`ControlInboxRunner` 的 busy 标志保证一次只处理一条。scan 编排在 `control-inbox-runner.ts`，有单测覆盖过期、失败写应答、单条异常继续、串行门。
- **超时如实报**：CLI 短轮询默认 30s（`WEMIND_CONTROL_TIMEOUT_MS`）；`brain.switch` 自动放大到 `启动新大脑 + 等在途回合结束 + 15s`，否则正确的长切换会被误报超时。超时/没等到 → 直接说「没等到回复」，**不假装成功**。
- **`.bridge` 凭据（升级期可用性）**：daemon 启动时把**自己的 pid** 写进 `control-out/.bridge`，并在启动时清空两个桥目录。CLI 拿它与 `daemon.pid` 比对——对不上说明 daemon 在跑**旧版本**（不认识桥），于是：**必须由 daemon 执行**的命令（`session new|resume`、`brain switch|worker|handoff`）**发出前**就拒绝并给出「`wemind restart <key>`」；**文件类**命令照常——`session rename|delete` 直接改登记表、`session list` 直接读登记表（附一行「按下次会用的那个大脑列」的说明）、`task-list` 读 `tasks.json`（只在 daemon 没跑时注明「上次记录」）。这把 30s～165s 的静默等待换成一句能照做的话。
- **安全边界**：请求里只有 `target`（**agent 名**）/`ref`/`name`/`page`/`expiresAt`，**没有也不可能有 `bin`/`args`/`shell` 的位置**——就算被伪造（进程本就能写账号目录，task-inbox 同性质），最坏也只是「选一个已装的 agent 或清掉自己的会话」。`parseControlRequest` 是唯一入口校验。

### 本地命令

| 命令                                                                                                       | 作用                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `task "<描述>" [--cwd <目录>] [--agent <名字>] [<key\|label>]`                                             | 派发任务（默认 cwd=终端当前目录；相对路径按终端当前目录解析，不存在/非目录提前报错）                                      |
| `task-list [<key\|label>] [--json] [--limit N]`                                                            | 任务列表（CLI 自己画**对齐表格**；默认只显示最新 50 条，`--limit` 可缩小；`--json` 走 daemon 任务 API，输出稳定 JSON）    |
| `task-status [<key\|label>]`                                                                               | 任务概览（任务表有记录时与 `task-list` 同一份；表为空才退回读 `task-state.json` 记录）                                    |
| `task-show <编号> [<key\|label>] [--json] [--full]`                                                        | 查看单条任务：状态、agent、轮次、工作目录、排队消息、最近结果；`--full` 不截断                                            |
| `task-resume-all [<key\|label>]`                                                                           | 把「待继续」的任务全部恢复运行（并行；与微信「全部继续」同一实现）                                                        |
| `task-reply <编号> "<内容>" [<key\|label>] [--from <编号>] [--expects-reply] [--request-id <id>] [--json]` | 回复/发话给任务；worker 用 `--from` 声明发送方任务；带 `--from`/`--request-id`/`--expects-reply` 时自动走 daemon 任务 API |
| `task-stop [<编号…\|全部\|all>] [<key\|label>] [--json]`                                                   | 只叫停这一轮（中止本轮信号 → 发 `session/cancel`，当刻判停、不重建进程；不删记录、不动收件人与暂存；不给编号 = 唯一那条） |
| `task-end [<编号…\|全部\|all>] [<key\|label>] [--json]`                                                    | 结束任务（杀进程 + 删记录；多个编号可写 `1,3` / `2-5`；JSON 模式会清理实际结束任务的媒体/暂存）                           |
| `task-restore [<编号\|关键词>] [<key\|label>]`                                                             | 恢复已结束的任务：带编号直接接回原会话（不自动运行，状态变为「等你回复」）；带关键词或不带只列候选（从聊天记录里找）      |
| `brain switch <agent 名\|auto> [--worker]`                                                                 | 热切换对话大脑 / 设默认任务大脑                                                                                           |
| `session list\|new\|resume\|rename\|delete\|current [<key\|label>]`                                        | 会话管理（走控制桥；省略账号 = 默认账号）                                                                                 |
| `brain handoff`                                                                                            | 生成交接摘要                                                                                                              |

两个入口最终都汇到同一套 task-manager，微信侧行为不变。

### worker 协作通道（2026-12-07）

worker 之间不建立直连 socket，也不互相暴露 ACP stdin；**daemon 仍是唯一 broker**。worker 需要另一个任务配合时，只向已有任务投递一条消息，由目标任务自己决定什么时候处理、要不要回复。任务没有父子关系，worker 不能派发新任务，也不能结束别的任务。

| 角色     | 列任务/看详情 | 给已有任务发消息 | 派发新任务 | 结束任务 |
| -------- | ------------- | ---------------- | ---------- | -------- |
| brain    | 是            | 是               | 是         | 是       |
| worker   | 是            | 是               | 否         | 否       |
| external | 是            | 是               | 是         | 是       |

通道按延迟从低到高：

1. **控制 MCP（首选）**：ACP 型 worker 在 `session/new|resume` 时拿到固定命令 `wemind control-mcp proxy`，并注入 `WEMIND_CONTROL_ROLE=worker`、`WEMIND_CONTROL_ACCOUNT=<账号>`；配置文件型 worker 在 `managed` 副本里拿到同样的条目和环境变量。worker 只看到 `wemind_help`、`wemind_daemon_status`、`wemind_whoami`、`wemind_task_list`、`wemind_task_status`、`wemind_task_inject`、`wemind_attach_file`，看不到 `wemind_account_list` 和派发/恢复/结束/移交工具（`wemind_task_handoff` 也不提供）。
2. **JSON CLI（无 MCP 兜底）**：`node <dist/cli.js> task-list --json`、`task-show <id> --json`、`task-reply <id> "..." --from <自己的任务编号> --json` 直接调用 daemon 本地 `POST /api/tasks`，不经过 `task-inbox/` 的 1 秒扫描；`task-whoami [--task <id>] --json` 只读对应账号的本地 `tasks.json`，不走 daemon。
3. **`task-inbox/` 文件桥**：继续服务旧 CLI 和人类命令，但不再是 Agent 协作主路径。

身份和权限：

- ACP 会话的控制条目把当前任务编号写进这次会话的 MCP 进程 env（`WEMIND_TASK_ID`）；连接会在多条任务间复用，所以**不把任务编号写进 worker 主进程 env**。
- 配置文件型 worker 可能复用 MCP 进程，调用 `wemind_task_inject` 时必须显式传 `from_task_id`，或 CLI 用 `--from <编号>`。它的 `wemind_whoami` 只读 MCP 进程 env，任务编号返回 `null`；编号从首轮任务提示里的「你的任务编号是 #N」读，或跑 CLI `wemind task-whoami --json`（CLI 还查父进程链）。
- worker 给自己发消息返回 `self_message_forbidden`；缺少身份返回 `worker_identity_required`；跨账号按 `task_not_found` 处理，不泄露任务是否存在。
- `from_task_id` / `--from` 必须是当前账号下**真实存在**的任务；不存在返回 `task_not_found`，和 header 不一致返回 `worker_identity_mismatch`。配置文件型 worker 没有 `WEMIND_TASK_ID` 时，body 里的 `from_task_id` 就是身份来源。
- `expects_reply: true` 必须同时有 `from_task_id`，否则返回 `invalid_argument`；不要指望不声明身份还能收到回复。
- 幂等键是「发送方身份 + requestId + 请求体指纹」：同一个 requestId 换了正文/目标会返回 `request_conflict`，不会把上一条的成功回执当成这一条。daemon 重启后去重表清空。
- `task-list --json` 默认取**最新** 50 条（不是最旧）；`task-show --full` 才返回不截断的排队消息与最近结果。每条任务带 `summary`（派发时从任务说明压成单行、最多 80 字并带 `…`；只落本机 `tasks.json`，旧记录缺省），列表/详情和 `wemind_task_list`/`wemind_task_status` 都带出它。
- **可发现性（worker 协作）**：worker 首轮 prompt 的 `[协作命令]` 补 `task-whoami` 与 MCP 工具提醒；忘了编号跑 `wemind task-whoami --json`（或 MCP `wemind_whoami`，配置型 worker 可能返回 null，改从首轮任务提示读）查当前身份，解析顺序 `--task` → `WEMIND_TASK_ID` → 父进程链，多账号只查 CLI 所选账号，非法账号显式报错，不在任务里返回 `task_id: null` 并给用法。
- 协作消息头带发送方编号、摘要、agent、状态（如 `#7（修登录 bug · codex · 进行中）`），并单独给出可直接复制的回信命令 `task-reply <发送方编号> "…" --from <自己编号> --json`（`expectsReply` 注明「需要回复」）。
- 失败提示可发现：目标编号不存在时列出本账号已有任务（最多 5 条，带摘要和剩余总数）；worker 缺身份提示末尾带 `CLI 用 --from <编号>（不知道编号跑 wemind task-whoami）`；超长正文（>16000 字）先给长度与上限，并提示拆条或写成文件只发路径（HTTP 与 MCP 同一文案）。
- `task-end` 无论单条、数组、`all` 还是省略编号，都按实际结束的任务编号清理媒体指针与暂存；失败/未结束的编号不会被误清。`task-stop` 不清理（记录还留着）。
- worker 控制 MCP 由 daemon 注入 `WEMIND_CONTROL_ROLE=worker` 和固定账号 `WEMIND_CONTROL_ACCOUNT`，不依赖旧 `--source` / `--key` 配置；`WEMIND_CONTROL_WORKER=0` 或 `WEMIND_CONTROL_MCP=0` 可关掉 worker 控制 MCP。关闭后仍可用 JSON CLI。

回执语义：

- `task-reply` / `wemind_task_inject` 返回的是**投递回执**（`immediate` / `queued` / `resumed`），不是目标任务的执行结果。
- 发送方不会自动收到结果；需要时用 `task-show <id> --json` 查看 `lastOutput`，或发消息时带 `expectsReply`，由目标任务用 `task-reply` 显式回复。`expectsReply` 只是提示，不是强制协议。
- worker 的协作消息不再额外给用户推「已记下」；目标任务的最终结果仍按原通知规则发给用户，所以发送方应在正文里写清楚「只回消息，不要给用户发最终汇报」这类边界。

## 7.6 安全

worker 指向真实目录 + 默认免审批（内置预设各用自己 agent 的开关）→ 微信回复即可驱动它在你电脑上全权操作（含 shell/写文件）。安全闸：

- **微信侧**：**平台只发送登录者本人的消息**（必须扫码登录该 bot 才能给它发消息）；代码里另有 `allowFrom` 登录者白名单兜底（默认拒绝、默认只放行登录者；poller 已对所有消息鉴权）。账号级指令（切脑/交接）由非登录者发会被短提示拒绝、不进大脑（兜底校验）。
- **本地侧**：能写 `task-inbox/`（或 `control-inbox/`）= 本机当前用户 = 机主，无需额外鉴权；控制桥的额外约束是**只收 agent 名与纯数据**（§7.5），所以「本机用户」这个前提被伪造请求利用时，最坏也只是选一个已装的 agent。
- **worker 控制面是防误用，不是强隔离**：worker 的角色靠 MCP 协议头/环境变量声明，同一 OS 用户仍可直接读 `control-mcp.json` 的 token、伪造本地 HTTP。`direct` Agent 若自己配置了 HTTP 版 `wemind_control`，WeMind 不改用户配置，进程 env 也不能给这个 HTTP 条目降权；需要强隔离时用独立 OS 用户、容器或任务级凭据。
- WeMind 写入 worker 副本的 MCP 集**永久排除 `wechat`**，防它抢自己的连接；Agent 真实配置里的 `wechat` 只告警，不阻止启动。

## 7.7 局限

- **不接管手动窗口**：任务必须跑在受控 worker 里。
- **单 session 串行**（ACP 限制）：**一条任务**同时只跑一件事——多任务靠多条连接（进程池），不是靠一个 worker 分时。
- **同时运行的任务数有上限**（默认 3，`WEMIND_MAX_WORKERS`），超出直接拒绝（不排队）。
- **连续发送上限共享**：worker 进展回传与对话大脑共用同一份约 10 条额度（一轮通常只推 1 条，几乎不触发；多任务并发时才需要留意）。
- **资源占用**：池里每个进程都是一个完整 agent（内存/网络），靠空闲回收与上限约束。
- 中断续跑的可行性最终取决于各 agent 能否 `load`/`resume` 回该会话（2026-10-29 实测：DSH `resume` 与 opencode `load` 能接回同一 sessionId；qoder 的任务续跑已实测（2026-10-27，1.1.78）。见 §7.9 与 [开发指南的端到端验收](11-开发指南.md)）。

## 7.7.1 任务回合也进聊天记录

每条任务回合（`kind = "task"`）同样写进 `<账号>/chat-history/chat.db`，由公共回合内核与 `tasks/task-runtime.ts` / `tasks/task-adapter.ts` 接入：

- 入站引用、`messageId`、附件元数据（文件名/大小/mime/语音转写/类型）经 `daemon/turn/inbound.ts` 的 `normalizeInbound()` / `attachmentMeta()` 统一整理，首轮、steer 与排队合并的多条 `InboundMessage[]` 都写入 `chat_turns.quote` 与 `chat_message_refs`（入站行）；
- 结果经 `DeliveryService` 统一发送并登记出站 ref，`sent_text` 是实际发出的内容（含任务标签/页脚；长文 `.md` 保留全文并记 `out_media` 与 media markdown 元数据），brain/worker 共用同一套出站回执；
- `history-port.ts` 的 `finalize` 会先 upsert worker 的真实 ACP sessionId 再写回合行和 FTS 检索行，记录失败仍不影响任务本身；事件来自同一套进度回调，任务回合和微信回合靠 `kind` / `task_id` 区分。
- 引用消息可反查本地聊天记录：用户引用 worker 的任务结果或自己发给 worker 的消息时，`history/quote-lookup.ts` 能找回原文（查不到退回占位）。
- 任务进度与大脑进度共用 boot 注入的同一份用户级 `ProgressService`（`TaskRuntimeDeps.progress` 必传，旧单例测试用进程级共享默认实例）；任务进度到线静默暂停，不会吞掉用户的「继续」（`poller.test.ts` 守着）。
- 任务首轮按项目 key 注入记忆卡（同一项目 key 一次，项目切换后重注入）；控制 MCP 的 `wemind_memory_*` 工具经 `x-wemind-cwd`/任务 cwd 解析当前项目，`memory.enabled` 关闭时不注入记忆卡且写工具拒绝。

## 7.8 配置项

| 变量                           | 默认                      | 说明                                                                                                                                           |
| ------------------------------ | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `WEMIND_WORKER_CWD`            | `<账号>/workspace/worker` | worker 默认工作目录的一次性覆盖；本地 `task --cwd` 仍优先                                                                                      |
| `WEMIND_WORKER_BRAIN`          | —                         | **默认任务大脑**（agent 名）。优先级：`WEMIND_WORKER_BRAIN` → `WEMIND_BRAIN`（env 回落）→ `brain.json` 的 `worker.agent ?? agent` → `auto`     |
| `WEMIND_MAX_WORKERS`           | 3                         | 同时运行的**任务**数上限                                                                                                                       |
| `WEMIND_IDLE_MAX`              | 2                         | 池中保留的**空闲** worker 进程数上限                                                                                                           |
| `WEMIND_WORKER_REAP_MS`        | 1800000                   | 空闲 worker 进程回收时间（30 分钟；**不是**单轮空闲超时）                                                                                      |
| `WEMIND_WORKER_LOAD_MS`        | 120000                    | 恢复会话（`session/load`）的超时；超时只说明慢，会换新进程重试一次                                                                             |
| `WEMIND_PROMPT_GRACE_MS`       | 60000                     | 超空闲预算后先警告、再给这么多宽限才发 `session/cancel`                                                                                        |
| `WEMIND_TOOL_IDLE_MS`          | 300000                    | 在途工具没声明 timeout 时的空闲预算                                                                                                            |
| `WEMIND_WORKER_IDLE_MS`        | 180000                    | 单轮 prompt 空闲超时                                                                                                                           |
| `WEMIND_WORKER_CAP_MS`         | 5400000                   | 单轮**报警**阈值（90min；不杀进程，只推送 + 任务列表亮 ⏰）；同一个数也是空闲预算天花板，每 5s 现读，改了不用重启                              |
| `WEMIND_WORKER_FIRST_FRAME_MS` | 30000                     | 首帧超时                                                                                                                                       |
| `WEMIND_WORKER_PROGRESS`       | `0`                       | 是否推全程文字进度                                                                                                                             |
| `WEMIND_WORKER_HOME`           | `<数据目录>/worker-home`  | **仅 `managed` 模式**的 worker 副本目录；`direct` 直接用真实 home                                                                              |
| `WEMIND_WORKER_MCP_EXCLUDE`    | `wechat`                  | 不继承的 MCP（`wechat` 强制排除）                                                                                                              |
| `WEMIND_TASK_SCAN_MS`          | 1000                      | daemon 扫描 `task-inbox/` 与 `control-inbox/` 的间隔                                                                                           |
| `WEMIND_CONTROL_TIMEOUT_MS`    | 30000                     | CLI 等 daemon 回话的上限（`brain switch` 自动放大）                                                                                            |
| `WEMIND_CONTROL_WORKER`        | 开启                      | 设为 `0`/`false`/`off`/`no` 时关闭 worker 控制 MCP 注入                                                                                        |
| `WEMIND_CONTROL_ROLE`          | —                         | 控制 MCP/CLI 的角色来源；ACP 会话或 managed 控制 MCP 条目由 WeMind 注入 `brain` 或 `worker`；配置型 direct 由首轮系统提示要求模型显式传 `role` |
| `WEMIND_CONTROL_ACCOUNT`       | —                         | brain/worker 的控制 MCP 固定账号 key；ACP/managed 由 WeMind 注入，配置型 direct 由首轮提示随 `role` 显式传固定账号；不放进 worker 主进程 env   |
| `WEMIND_CLI`                   | —                         | worker prompt 里的 CLI 入口覆盖；未设置时用 daemon 的 `process.argv[1]`                                                                        |
| `WEMIND_TASK_ID`               | —                         | 控制 MCP proxy 当前会话的任务编号；只放在单会话的 MCP env，不放 worker 主进程 env                                                              |

## 7.9 测试覆盖

- `task-manager.test.ts`（兼容入口回归）：任务表 —— 派发/waiting/回话续跑/stop、**进入 waiting 时 `release(conn)`（不占并发名额）**、**编号递增不复用**、`injectTask` 不指定编号时回一份编号清单、`任务 <agent 名>：正文` 解析与 agent 路由、指定 agent 不改默认任务大脑（回归护栏）、上限拒绝、stop 单条/全部、**provider 报错（余额不足）→ 转「待继续」、回 `#n 继续` 能续跑**、**裸「继续」不进任务（2026-12-09 收缩）**、**任务结果/中断推送末尾带 `#n 正文` 的回复提示**，**协作可发现性（摘要 80 字、消息头带发送方摘要/状态/回信命令、编号不存在列已有任务、缺少身份与超长提示）**，以及 `providerIssue()` 的分类（余额/密钥/402/模型名 → 归类；429/超时/网络 → 不归类）。
- `worker-pool.test.ts`：纯策略（`planAcquire`/`planReap`）—— 复用同 agent + 同 cwd 的空闲、cwd 不同即不同身份、回收最旧腾位、上限判定、空闲阈值。
- `pool-spawn.test.ts`：**真起进程**验池的行为——同 agent + 同 cwd 第二次任务复用同一条连接（只 spawn 一次）、换 cwd 起新进程、回收后进程消失。
- `task-store.test.ts`：`tasks.json` 往返、损坏降级为空表、中断态标记、编号跨重启连续、`summary` 落盘/旧记录缺省/坏类型丢弃。
- `cli/subcommands/task-whoami.test.ts`：`WEMIND_TASK_ID`、父进程链、`--task` 显式编号命中，以及找不到任务时的 `null` 与用法提示。
- `pid-record.test.ts`：`brain.pid`/`workers.pid.json` 的整数/JSON/数组三种形态兼容读。
- `control-mcp/server/task-api.test.ts` / `cli/subcommands/cli-task-api.test.ts`：worker 权限、自消息、`requestId` 幂等、JSON 信封与参数错误。
- `agents/managed/mcp-brain-control.test.ts`：worker 角色注入、开关、managed 副本替换 brain 控制条目；`control-availability.test.ts` 覆盖配置型 direct 的首轮角色/账号提示，`cli-control-mcp.test.ts` 覆盖外部子进程不继承残留账号/任务环境。
- `memory/memory.test.ts`：记忆库版本/回滚/导出默认状态、每日本地任务失败跳过与跨项目拒绝、周复盘、调度器锁冲突重试与记忆卡注入。

**已实测（2026-10-29）**：同 agent 并发（opencode 两条）一轮样本未见互踩（长期风险仍在）；被强杀后 DSH（`resume`）/opencode（`load`）能接回原任务会话；qoder 任务续跑已实测（2026-10-27，1.1.78）。**仍未单独测**：`taskkill /T /F` 在 `session/load` 途中、以及杀池中某个特定 pid 的行为。结论与测量脚本见 [开发指南的端到端验收](11-开发指南.md)。

## 7.10 任务移交（电脑 ↔ 微信）

- 状态机新增 `on_computer`（待电脑继续）：任务记录、会话映射、cwd 保留，不占 worker 并发、不接微信消息、不参与自动恢复，daemon 重启保持该状态。
- `tasks/task-runtime.ts` 的 `handoffTask()`：电脑端本地会话交进微信，写 `worker-sessions.json` 与 `session-cwd.json`，同 session 正在 `running`/`pending` 时拒绝（`task_busy`）；已有 `on_computer`、`interrupted` 或 `waiting` 任务复用原编号（`waiting` 原地更新摘要/最近结果，保留轮次/用量/首次开始时间），否则新建 `waiting` 任务。控制 MCP 对外是 `wemind_task_handoff`（brain 与外部本地 Agent 可用，worker 不可用），CLI 是 `wemind task-handoff`。pi 移交时会预登记 `~/.pi/pi-acp/session-map.json`，避免 pi-acp 首次恢复同步扫描整个 pi 会话库（冷盘时可超过 120s 恢复超时）。
- 自然语言入口：本地 Agent 接好控制 MCP 后，用户说「转到手机继续 / 转为手机任务 / 转为 WeMind 任务 / 转为微信任务」等即可由 Agent 调用 `wemind_task_handoff`（工具只写会话记录，不关闭本地 Agent 进程；成功后 Agent 应停手并提示用户关闭当前本地会话）；省略 `session_id` 时 `sessions/local-session.ts:findLatestLocalSession` 按 `agent`+`cwd` 查最近本地会话（支持 `pi`、`claude-code`、`codex`、`opencode`），只读首行/数据库元数据；找不到则提示显式传 `session_id`。
- `handoffToComputer()`：微信指令 `电脑继续 <编号>`（`/computer-continue`、CLI `wemind task-computer-continue`）把任务转 `on_computer`；running 时停本轮并释放/丢弃 worker，回复本地恢复命令（来自 agent 定义的 `resumeCommand`，未配则回退会话 ID/工作目录）。
- 单写者：同一 `sessionId` 顺序恢复可行，并发恢复会互相覆盖会话文件，所以交接前必须停掉另一侧；详见 [`docs/设计文档/任务移交（电脑↔微信）设计与实现.md`](../设计文档/任务移交（电脑↔微信）设计与实现.md)。
- 测试：`tasks/task-handoff.test.ts`；UI 契约/TUI 的任务状态计数与筛选同步包含 `on_computer`。

---

接下来：[8. 数据存储与多账号](08-数据存储与多账号.md) 梳理所有写入磁盘文件与多账号机制。

> **日志格式（2026-11-11 起）**：运行日志统一由 `core/logging.ts` 的 `createLogger(scope)` 输出，格式为 `[wemind/<scope>][INFO|WARN|ERROR|DEBUG] …`，全部写 stderr（MCP 的 stdout 仍是 JSON-RPC 通道）；CLI 用户输出走 stdout 的 `print()`，不加前缀、不加级别。本文正文中的日志样例可能省略了级别标记，实际每行都有。`wemind log --errors` 精确认 `[ERROR]/[WARN]` 标记，升级前写入的旧日志仍按关键词兼容。`WEMIND_LOG_LEVEL=debug` 才输出 DEBUG（目前没有 debug 调用点，属预留级别）。

> **异常退出的 stderr 尾部（2026-12-12 起）**：agent 进程非 0 退出（`exited code=1` 之类）时，日志会紧跟着补一段 `stderr 尾部:` 和最后 20 行原始输出。以前 `onStderr` 是空实现，`code=1` 到底为什么退出在日志里查不到——`process.exit(1)`、未捕获异常、ACP 连接关闭后框架退出都是 1，光看退出码无法区分。正常退出（`code=0`）不打印，所以平时不多一行。worker 与 brain 两侧同一套（`acp/protocol/stderr-tail.ts` 的 `StderrTailer`：跨 `data` 块拼接残行、退出时同步排空管道、600ms 补偿窗口）。
