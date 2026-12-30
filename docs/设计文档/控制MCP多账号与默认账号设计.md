# 控制 MCP 多账号与默认账号设计

> 最后核对：2026-12-30
> 范围：控制 MCP 的多账号统一入口（全局 hub 服务 + stdio proxy）、默认账号规则与登录/删除流程、相关 CLI 与配置命令
> 状态：已实施（2026-12-28）
> 现行入口/角色/配置/兼容性以 [控制MCP共享配置与账号路由设计](控制MCP共享配置与账号路由设计.md) 为准（2026-12-30）；本文的 hub 架构、账号解析与默认账号规则仍然适用，旧的 `--key`/钉死配置段落已同步更新。
> 结论：控制 MCP 的账号内 HTTP 服务保持不动，全局控制 MCP hub 作为固定入口；HTTP hub 与固定 stdio proxy 共用一套路由/工具面，调用时用 `account` 选账号、不传走默认账号；只有 `brain` 能派发/恢复/结束；`wemind_task_handoff` 允许 `brain` 和外部本地 Agent（worker 不能）。默认账号规则：第一个登录账号自动默认；登录第二个及以后账号时询问是否切换；删除默认账号按加入时间接替。

## 1. 现在是怎么跑的

### 1.1 账号与默认账号

- 账号注册表是数据根目录的 `accounts.json`（`packages/wechat-ilink-core/src/store/accounts.ts`）。数据根 `WEMIND_ROOT` 默认 `~/.wemind`，可用 `WEMIND_HOME` 覆盖。
- 每个账号的数据放在 `<数据根>/<key>/`，key 是账号哈希；label 是用户可见名，可以重复或改。`listAccounts()` 按 `addedAt` 排序。
- `registerAccount(meta)` 在注册表还没有默认账号时，把第一个注册的账号设为默认（`if (!reg.default) reg.default = meta.key`）。登录流程在第二个及以上新账号时按交互/`--default`/`--no-default` 处理并提示当前默认（见 §4.7）。
- `getDefaultKey()`：注册表 `default` 对应的账号还在就返回它，否则返回 `addedAt` 最早的账号的 key；`wemind set-default <key|label>` 可显式修改默认账号。
- `unregisterAccount(key)` 删除默认账号时，按 `addedAt` 最早（同时间按 key 排序）选接替账号；没有剩余账号则默认置空，并返回 `previousDefault` / `nextDefault` 供 `wemind delete` 打印提示。
- `pickKey(sel)`（`packages/wechat-daemon/src/cli/cli-context.ts`）是各命令没指定账号时的取账号顺序：环境变量 `WECHAT_ACCOUNT` → 环境变量 `WECHAT_DATA_DIR` 的目录名 → `getDefaultKey()` → 都没有就报错。CLI 里几十处调用都依赖它。
- TUI 初始选中的是列表第一个账号（`apps/tui/internal/api/discover.go` 将默认账号排第一，`apps/tui/internal/ui/model.go:1184` 取 `m.accounts[0]`）。

### 1.2 控制 MCP 是谁在提供、怎么连

- **每个账号的 daemon 内**都跑一个本地 HTTP 控制服务：`packages/wechat-daemon/src/daemon/boot/index.ts` 调 `startControlMcpServer()`（`control-mcp/server/server.ts`）。它绑 `127.0.0.1`，端口由 `WEMIND_CONTROL_PORT` 决定（默认 0，随机端口），每次启动生成随机 token，把地址和 token 写进该账号目录的 `control-mcp.json`（`control-mcp/server/runtime.ts`）。端点包括 `/mcp`、`/health` 和任务 API，带 Host/Origin 校验和 Bearer 鉴权。控制服务启动失败只告警，不影响 daemon 正常收消息。
- **全局 hub**：独立单例服务，默认监听 `http://127.0.0.1:8777/mcp`（`WEMIND_CONTROL_HUB_PORT` 可改），token 持久保存在 `<WEMIND_ROOT>/control-hub.token`，由 `control-mcp/hub/`（service/manager/router/hub-tools/registry/state）实现，`wemind start` / `daemon` 自动确保它在跑。它按账号读取各 daemon 的 runtime 并转发，不直接读任务/记忆数据。
- **stdio 代理**：固定命令 `wemind control-mcp proxy`（不再有 `--key`/`--source`）。ACP/managed 的内部 brain/worker 由条目环境变量 `WEMIND_CONTROL_ROLE` + `WEMIND_CONTROL_ACCOUNT` 固定身份；外部客户端通过工具参数 `account`/`role` 选择，默认账号/受限工具集。stdio 与 HTTP hub 共用 `hub/hub-tools.ts` + `hub/router.ts`，不依赖 hub 进程运行；细节见共享配置设计。
- **HTTP 配置**：`control-mcp print-config` 输出固定 hub 条目（URL + 持久 token），不再依赖随机端口/自动发现；`--stdio` 输出固定 `node <cli.js> control-mcp proxy` 命令。
- **配置安装**：`control-mcp install --agent <名字>` 要求 Agent 是 `mcpDelivery: "config"` 且处于 `direct` 模式（`managed` 由 daemon 自动写副本）。写入固定 hub HTTP 配置（按 Agent 的 `mcpHttpType` 生成 `http/streamableHttp/remote`），不再写 `--key`；`status` 比较当前条目与固定入口判断是否过期。
- **brain 与 worker**：ACP 型在会话 `mcpServers` 注入固定 stdio 条目（env 带 `WEMIND_CONTROL_ROLE` + `WEMIND_CONTROL_ACCOUNT`）；`mcpDelivery: "config"` 的 managed 副本写同样的固定条目；direct 配置型用共享 HTTP 配置，由首轮系统提示要求传 `role` + 固定 `account`。`WECHAT_DATA_DIR` 只对内部 brain/worker 的托管 stdio 条目保留，外部 stdio 与 HTTP hub 忽略它。### 1.3 工具面

- 所有控制 MCP 工具定义集中在 `packages/wechat-daemon/src/control-mcp/shared/tool-catalog.ts`（账号相关工具）与 `shared/account-free-tools.ts`（help/agent_* 账号无关工具）；daemon 的 `server/tools.ts` 与 hub 的 `hub/hub-tools.ts` 共用同一份定义与描述，避免漂移。
- 账号相关工具包括 `wemind_whoami`、`wemind_daemon_status`、任务工具（list/status/dispatch/inject/restore/handoff/stop）、`wemind_attach_file`、记忆工具；共享工具面额外提供 `wemind_account_list`。
- 角色权限：只有 `brain` 能用 `wemind_task_dispatch` / `restore` / `stop`；`wemind_task_handoff` 允许 `brain` 和外部本地 Agent（`role` 省略或 `external`），`worker` 不能用。`role=brain/worker` 必须同时传 `account`，缺 `account` 报错；`role=external` 或省略时 `account` 可选（默认账号）。共享 HTTP hub 的 `tools/list` 是全量列表，限制在 `tools/call` 生效；ACP/managed 固定 stdio 身份会按角色过滤列表且不暴露 `account`。
- `shared/instructions.ts` 有 `CONTROL_HUB_GUIDE`（共享多账号工具面）、`CONTROL_MCP_GUIDE`（brain）、`WORKER_CONTROL_MCP_GUIDE`（worker）、`EXTERNAL_CONTROL_MCP_GUIDE`（账号 daemon 直连 external），用于 MCP initialize 的 `instructions`、`wemind_help` 和 `wemind control-mcp instructions`。### 1.4 设计时的问题（均已解决）

1. 外部 Agent 连不上某个具体账号之外的能力：配置写死 `--key` 就永远只连那一个账号，不能按调用选账号。
2. 不写 key 的 stdio 代理和 `print-config` 依赖「恰好只有一个账号在运行」的自动发现；多账号都在运行时直接报错。
3. `print-config` 输出随机端口，配置不可长期复用；换账号要重新生成配置。
4. 默认账号机制半成品：首个账号自动默认，但登录时看不到、改默认缺命令、删除默认后接替顺序不是最早加入的。
5. 工具定义与说明只服务单账号场景，没有账号列表或账号参数。

## 2. 需求与已确认原则

### 2.1 用户确认的原则

1. **账号相关工具基本只在 brain、worker 中使用**：它们本身就是某个账号 daemon 调起的，天然知道账号；普通 Agent 环境里调用账号相关工具是少数场景。
2. **WeMind 有默认账号概念**：除了显式指定账号，其它需要账号但没指定时一律走默认账号。默认账号规则要完善：
   - 登录的第一个账号自动设为默认；
   - 登录第二个及以后账号时，明确提醒当前默认账号是哪个、询问是否把新登录的账号设为默认；
   - 说明默认账号影响哪些功能。
3. **尽量不新增后台服务**，优先沿用、改造现有服务。
4. **要做就一次做好**，以最佳实践和最好方案为准，不只考虑简单做法。
5. 先用设计文档把需求和讨论整理清楚，确认后再在新分支写代码。

### 2.2 讨论中拍板的决定

| 话题                        | 决定                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 外部 MCP 用 HTTP 还是 stdio | 两种都要支持；HTTP 用固定入口，stdio 外部代理也给不含 key 的多账号模式                                                                                                |
| 多账号入口放哪              | 放宽原则 3 后选 B 方案：独立全局 hub 服务，不放某个账号 daemon 里（单点），也不放某账号的 watchdog（生命周期跟着账号走）                                              |
| 登录第二账号默认账号询问    | 默认答案否 `[y/N]`；支持 `--default` / `--no-default`；非交互终端不提问，只打印当前默认并提示 `wemind set-default`                                                    |
| `account` 参数值            | 接受账号 key 或 label（label 能唯一匹配才有效，重名要求传 key）                                                                                                       |
| 旧的外部配置                | 旧 `--key`/`--source` 配置不兼容、不自动改；启动报错并提示重新 `install` 或按固定命令更新；`status` 标记过期                                                          |
| brain/worker                | ACP/managed 用固定 stdio + `WEMIND_CONTROL_ROLE`/`WEMIND_CONTROL_ACCOUNT` 固定身份；direct 配置型用共享 HTTP + 首轮提示显式 `role`/`account`；旧 `--key` 钉死不再兼容 |

## 3. 方案比较与选择

| 方案                       | 做法                                                        | 优点                                                              | 缺点                                                                                               |
| -------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A：账号 daemon 兼任 hub    | 某个账号 daemon 额外监听固定端口，代理到其它 daemon         | 不新增进程                                                        | 谁抢到端口谁当 hub；该账号 daemon 重启/退出会导致其它账号的 hub 入口不可用；端口归属和错误处理混乱 |
| B：独立全局 hub 服务       | 新增一个单例 hub 进程，账号 daemon 只作为下游目标，原样保留 | 生命周期独立于账号；固定地址+持久 token；状态清晰；崩了能单独自愈 | 多一个后台进程与一套启停管理                                                                       |
| C：每账号独立遵循端口/配置 | 每个账号 daemon 监听固定端口，外部配置切换地址              | 无新进程                                                          | 每个 Agent 配置仍要写死账号，无法用 `account` 参数切换，没解决核心需求                             |

选 **B**。它满足「外部一份固定配置、调用时用参数选账号」，brain/worker 也走同一套路由但由固定身份钉在自己账号；账号 daemon 的 `startControlMcpServer()` 保留为下游目标，不要求端口固定。

## 4. 总体设计

````text
                      ┌──────────────────────────────────────────────┐
外部 Agent (HTTP) ───▶│ 全局控制 MCP hub（单实例）                    │
                      │ 127.0.0.1:8777/mcp；固定 token                │
                      │ 账号路由 / 角色权限 / 本地执行账号无关工具      │
                      └───────────────┬──────────────────────────────┘
                                      │ 按账号读 <账号>/control-mcp.json
外围 Agent (stdio) ─▶ wemind control-mcp proxy（固定命令）
                      └─ 复用同一套 hub 路由（不依赖 hub 进程）

brain / worker ──────▶ 同一固定 stdio 命令（ACP/managed 带 role/account env）
配置型 direct ───────▶ 共享 HTTP 配置 + 首轮提示显式传 role/account
                      ▼
                  账号 daemon 控制服务
```### 4.1 账号解析规则

统一规则：**显式指定优先，否则默认账号，不自动回退到其它账号。**

- 工具的 `account` 参数：先按 key 精确匹配（key 为 16 位十六进制），不中再按 label 匹配且必须唯一；找不到或重名报错并列出可用账号。不接受空字符串当"选默认"。
- 未指定：取注册表默认账号（`getDefaultKey()`）。默认账号存在但其 daemon 没在运行时报错，提示 `wemind start <账号>`，**不会**偷偷改选另一个活着的账号。
- 注册表一个账号都没有时报错，提示先 `wemind login`。
- 只对账号相关工具解析账号；`wemind_help`、`wemind_agent_*`、`wemind_account_list` 不需要账号。

典型错误提示：

- `没有指定账号，且还没有登录任何账号。先运行 wemind login。`
- `找不到账号「foo」。可用账号：a1b2c3d4e5f6a7b8（小明）、…`
- `默认账号 a1b2c3d4e5f6a7b8（小明）的 daemon 没在运行，先 wemind start a1b2c3d4e5f6a7b8。`
- `账号 a1b2c3d4e5f6a7b8 的 daemon 已退出（control-mcp.json 还在），先 wemind start a1b2c3d4e5f6a7b8。`

### 4.2 工具目录与调用路由（共用定义）

目的：不让 daemon 与 hub 各维护一份工具名、描述和参数 schema。

- `control-mcp/shared/tool-catalog.ts` 集中定义账号相关工具的元数据（name、description、参数 zod shape）；账号无关工具处理器在 `shared/account-free-tools.ts`。daemon 的 `server/tools.ts` 与 hub 的 `hub/hub-tools.ts` 从同一份定义构建。
- **账号内 daemon**：`tools/list` 不出现 `account`/`role` 参数；按 `source`（brain/worker/external）过滤工具与语义（worker 不可用 dispatch/restore/stop/handoff；外部不可用 dispatch/restore/stop、可用 handoff；worker 额外要求任务身份）。
- **共享 hub 工具面**（HTTP hub 与未固定身份的 stdio proxy）：
  - 账号相关工具追加可选 `account: string` 和可选 `role: "brain"|"worker"|"external"`；`wemind_account_list` 本地执行，返回 `{ default, accounts: [{ key, label, default, running }] }`。
  - 账号无关工具本地执行，不需要 daemon 在运行；`wemind_help` 返回 hub 版说明。
  - 每次调用按参数判权：只有 `role=brain` 能用 dispatch/restore/stop；handoff 允许 `role=brain` 与外部（`role` 省略或 `external`），`worker` 不能调用；`role=brain/worker` 必须同时传 `account`；`role=external` 或省略时 `account` 可选（默认账号）。
  - `tools/list` 阶段拿不到角色，列表始终是全量工具；限制在 `tools/call` 生效。
- **调用转发**：hub 解析 `account` → 按注册表读取 `<账号目录>/control-mcp.json`（内部 brain/worker 在前台自定义数据目录时可用 `dataDir` 直连；外部忽略 dataDir）→ 去掉 `account`/`role` 字段后调用目标 daemon 的 `tools/call`。每次调用重新读 runtime，不缓存跨请求连接；只转发一次，不跨账号重试。连接失败时检查 daemon pid 身份，区分「未运行」与「不响应」。
- 账号相关工具统一在 daemon 执行；hub 不直接读任务/记忆数据。### 4.3 全局控制 MCP hub 服务

**文件**：`packages/wechat-daemon/src/control-mcp/hub/`

- `service.ts`：HTTP 服务，复用 `server/server.ts` 的 Host/Origin 校验、Bearer 比较逻辑；端点：
  - `POST /mcp`：hub 的 MCP 端点，支持 initialize / tools/list / tools/call；请求上下文取 `x-wemind-cwd`，忽略外部传入的 `x-wemind-source`/`x-wemind-task-id`（角色只来自工具参数，不是可信身份头）。
  - `GET/HEAD /health`：返回 `{ ok: true, role: "hub", protocol: 1, version, pid }`，不返回 token 和账号信息。
- `router.ts`：账号解析、runtime 读取、调用转发、`wemind_account_list` 数据。
- `hub-tools.ts`：从 `tool-catalog.ts` 构建共享工具面并分发工具调用。
- `instructions.ts`：`CONTROL_HUB_GUIDE` 多账号说明；固定 stdio 的 brain/worker 仍用各自的 guide。
- `state.ts` / `registry.ts` / `manager.ts`：持久 token 与 runtime/端口文件、账号注册表读取、wrapper 守护与启停。

**文件与 token**：

- 运行态 `<WEMIND_ROOT>/control-hub.json`（url/port/token/pid/version/startedAt，0600，原子写；hub 正常停止时删除）。
- 持久 token `<WEMIND_ROOT>/control-hub.token`（首次生成，0600；hub 停止/重启/升级都复用；删除或损坏才重新生成，旧配置随之 401）。首次启动会把旧 `control-hub.json` 里的 token 迁移到独立文件。
- 上次实际监听端口 `<WEMIND_ROOT>/control-hub.port`（hub 停止后配置比对仍能还原同一 URL）。
- 端口：默认 `8777`（W/M 的 ASCII 码 87/77），可用 `WEMIND_CONTROL_HUB_PORT` 覆盖；被占用时报错写日志，不自动换端口。
- 日志：`<WEMIND_ROOT>/logs/control-hub.log`，沿用滚动日志工具。
- hub 是按数据根的单实例；同机多个 `WEMIND_HOME` 共用默认端口时会冲突，需各自设端口。

**鉴权**：hub 始终要求 `Authorization: Bearer <token>`（`WEMIND_CONTROL_AUTH=0` 只作用于账号内 daemon 控制服务，不影响 hub）；只绑 `127.0.0.1`，保留 Host/Origin 校验。

**守护与单实例**：

- `manager.ts` 的 `wemind _hub-watchdog` wrapper 守护 `wemind control-mcp hub run` 子进程：崩溃后约 5 秒重拉，连续崩溃到上限停止并写日志；并发启动冲突以退出码 75 交给调用方等待已有 hub 就绪。
- 单实例判断看 `control-hub.json` 的 pid 是否存活且进程身份匹配（`shared/process/proc-identity.ts`）；已有一个在跑时再启动直接提示并返回。
- 子进程 detached 启动，停止用现有杀树工具；`hub stop` 清理运行态，保留 token 和端口文件。

**CLI 命令**（`wemind control-mcp hub ...`）：

- `start`：未运行则拉起，已运行提示并成功返回（幂等）；`stop`：停 wrapper/hub，未运行也正常提示；`status [--json]`：运行态、pid、URL、版本、端口、默认账号（不打印 token）；`restart`：停后重新拉起。
- `WEMIND_CONTROL_MCP=0` 时 `wemind start`/`daemon` 不自动拉起 hub，`hub start` 提示已被禁用；已有 hub 仍可由用户手动启动/停止。### 4.4 stdio proxy

`wemind control-mcp proxy` 只保留固定命令（不再有钉死模式/`--key`/`--source`），但按进程环境分两种身份：

1. **固定内部身份**：`WEMIND_CONTROL_ROLE=brain|worker` + `WEMIND_CONTROL_ACCOUNT=<key>`（由 WeMind 生成的 ACP/managed stdio 条目注入；只有内部 role 才读账号环境变量，缺 account 直接报错）。工具列表按角色过滤，不暴露 `account` 与 `wemind_account_list`；路由只用该固定账号（前台自定义数据目录时可带 `WECHAT_DATA_DIR` 内部直连）。
2. **共享外部身份**：没有内部 role 环境变量（外部客户端，或 config-direct 走共享 stdio 的情况）。使用 `hub/router.ts` + `hub-tools.ts` 的全量共享工具面，每次调用按参数 `role`/`account` 判权/路由；不依赖 hub 进程运行，也不需要 hub token。

外部 stdio 与 HTTP hub 的账号解析、角色权限、错误文案来自同一套代码；外部 stdio 忽略继承的 `WECHAT_DATA_DIR`。`WEMIND_TASK_ROLE=worker` 只用于 CLI 任务 API，不影响 stdio proxy。### 4.5 配置安装、打印与状态

- `control-mcp install --agent <名字>`：只写固定 hub HTTP 配置（无 `--key`）。如果 hub 还没运行，先确保 hub 启动生成 token/端口，失败则报错不写配置；按 Agent 的 `mcpHttpType` 生成 `http` / `streamableHttp` / `remote`，写固定 `url` + `Authorization: Bearer <token>`。`managed` 自动写副本；`mcpDelivery` 不是 `config` 的 Agent 明确报错。
- `control-mcp status --agent <名字>`：比较当前条目与固定入口；hub 停止时按持久 token/端口还原同一条目，不误报过期。旧的带 `--key` 条目或旧随机端口 HTTP 配置会显示「已安装但已过期」，提示重新 `install`，不自动改用户配置。
- `control-mcp print-config`：`--http`（默认）先确保 hub 运行再输出固定 hub 配置，可带 `--agent <名字>` 按该 Agent 的 `mcpHttpType` 输出 `type`；`--stdio` 输出固定 `wemind control-mcp proxy` 命令（节点 + CLI 入口，无账号/角色/token）。
- `install --dry-run` 不启动 hub（仍可读取/初始化持久 token 用于预览）；配置语法坏了报错不覆盖，写入前备份。### 4.6 brain / worker 固定身份

- ACP 型 brain/worker：`activeMcpServers` / `workerSessionMcpServers` 在会话 `mcpServers` 注入固定 stdio 条目，env 带 `WEMIND_CONTROL_ROLE` 和 `WEMIND_CONTROL_ACCOUNT`（worker ACP 条目还带当前任务 `WEMIND_TASK_ID`）。
- `mcpDelivery: "config"` 的 managed 副本：`applyBrainCopy` / `applyWorkerCopy` 写同样的固定 stdio 条目与环境变量；取不到账号 key 时不生成可切换的共享条目。
- direct 配置型 brain/worker：读真实 Agent 配置里的共享 HTTP 配置，WeMind 首轮系统提示要求每次调用显式传 `role`（brain/worker）+ 固定 `account`；`role=brain/worker` 缺 `account` 报错。配置型 direct 走共享 HTTP 时要求账号已登记在 `accounts.json`（HTTP hub 不读 dataDir）。
- 账号内 daemon 的 `startControlMcpServer()` 端口、token、端点、工具定义保持共用目录构建；工具权限按 source 过滤。### 4.7 默认账号机制

**注册第一个账号**：`registerAccount` 现有的「首个账号自动成为默认」保留，登录输出追加一行说明：已设为默认，以及默认账号影响什么（简短一行 + 文档指引）。

**登录新账号（已有默认账号时）**：

- 在 `cli-login.ts` 登录成功、注册账号之后、可选自动启动之前处理。
- 交互终端（stdin/stdout 都是 TTY）：输出当前默认账号 `当前默认账号：<label>（<key>）`，询问 `是否把刚登录的 <label> 设为默认账号？[y/N]`，默认否。回答 y 才调 `setDefaultKey(newKey)`。
- 命令行带 `--default`：直接设为默认，不提问；带 `--no-default`：保持原默认，不提问。两个同时传报错。
- 非交互终端：不提问，打印当前默认账号和一行提示 `要切换默认账号运行 wemind set-default <key|label>`。
- `wemind login` 已支持 `--default` / `--no-default` 并在用法说明中列出。

**显式切换**：`wemind set-default <key|label>` 已实现（`manage.ts` 接 `setDefaultKey(resolveKey(...))`），输出新的默认账号；`wemind list` 继续用 `[默认]` 标记。

**删除账号**：

- `unregisterAccount` 删除的是默认账号时，默认改为剩余账号里 `addedAt` 最早的那个；没有剩余账号则默认置空。返回结果让 `wemind delete` 能打印接替提示：`默认账号已改为 <label>（<key>）` 或 `已没有账号，默认账号置空`。
- 删除非默认账号不影响默认。

**默认账号影响范围（写进文档并告诉用户）**：

- `wemind` CLI 里所有需要账号但没指定的命令（`pickKey` 链路）：start/stop/restart 单账号省略、log、config、login 时相关命令等。
- 外部控制 MCP（hub / stdio hub 模式）不传 `account` 时调用的账号。
- TUI 启动时默认选中的账号。
- 不影响：显式指定了账号的命令或外部调用；brain/worker 的固定身份；`wemind start/stop/restart` 不带参数时仍然是全部账号；每个账号的数据隔离和 `accounts.json` 结构。

### 4.8 进程生命周期整合

- `wemind start`（全部或单账号）：账号 daemon 启动成功后，调用 `ensureControlHub()` 确保 hub 在运行；hub 启动失败只告警，不影响账号启动结果（与账号内控制服务失败只告警一致）。`WEMIND_CONTROL_MCP=0` 时跳过。
- `wemind daemon`（单账号直接启动方式，也被开机自启配置使用）：同样在控制服务启动阶段调用一次 `ensureControlHub()`，保证自启不论用 `start` 还是 `daemon` 都能带上 hub。
- `wemind restart <账号>`：重启该账号，再确保 hub 在运行；不重启 hub 本身（别的账号可能还在用）。`wemind restart` 不带参数：重启全部账号，并重启 hub（若 hub 未运行则拉起）。走 `--detach` 延迟重启时，延迟执行的那次 `restart` 覆盖同样的范围。
- `wemind stop <账号>`：只停该账号，不停 hub（其它账号可能还在用这个入口）。`wemind stop` 不带参数：停全部账号，并停 hub（即停止整个 WeMind）；`wemind control-mcp hub stop` 仍可单独停 hub。
- `wemind rebuild` / `wemind upgrade`（`cli/apply-orchestrator.ts`）：
  - 更新前记录 hub 是否在运行；在停 daemon 阶段一起停 hub（避免二进制/脚本被替换时旧 hub 还在跑旧代码）。
  - 新版本校验通过并启动 daemon 后，只要至少有账号 daemon 被启动，就确保 hub 在运行（启动或重启 hub）；`--no-restart` 时只停止不启动（与账号 daemon 一致）。
  - 回滚时如果升级前 hub 在运行则恢复旧 hub。
- hub 状态文件/日志路径与账号数据分开，账号数据隔离约束不变；`<数据根>/.agents/` 仍共享。

## 5. 错误与边界

| 场景                               | 行为                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| hub 端口被占                       | hub 启动失败，日志写明端口和进程占用提示；`hub status` 显示未运行；不自动换端口                     |
| hub 端口改了（环境变量变化后重启） | `control-hub.json` 更新 url；已有外部配置需重新 `print-config`/`install` 或手动改端口；升级说明提醒 |
| hub token 文件损坏/删除            | 重新生成 token 并覆盖文件，旧外部配置 401，重新安装即可                                             |
| 多个 hub 实例同时启动              | pid 身份检查阻止第二个，提示已在运行                                                                |
| 没有账号                           | hub 正常跑；`wemind_account_list` 返回空列表和 default null；账号相关工具报无账号提示               |
| 显式账号不存在/重名                | 明确报错并列出可用账号                                                                              |
| 默认账号 daemon 未运行             | 明确报错并给出 `wemind start <key>` 提示，不回退到其它活账号                                        |
| 调用中 daemon 重启（token/端口变） | 本次调用失败报错；下次调用重新读 runtime 自动恢复                                                   |
| hub 进程崩溃                       | wrapper 重拉；工具里传了账号 key 的调用不受影响（下次连接恢复）                                     |
| `WEMIND_CONTROL_MCP=0`             | hub 不自动启动、`hub start` 拒绝；已有 hub 进程仍可能由用户之前启动（文档说明）                     |
| 旧外部配置                         | 旧 `--key`/`--source` 配置不兼容：`proxy` 启动报错提示重新 `install` 或按固定命令更新；`status` 标记过期，不会自动修改 |

## 6. 兼容性与对外变化

会进入 CHANGELOG 的用户可见变化：

1. 新增 `wemind control-mcp hub start|stop|status|restart` 和全局固定入口（默认 `http://127.0.0.1:8777/mcp`，持久 token）。
2. 外部 MCP 固定配置指向 hub（HTTP）或固定 stdio 命令；`wemind control-mcp install --agent <名>` 只写固定 hub HTTP 配置，不再写 `--key`。
3. 外部 stdio `wemind control-mcp proxy` 只保留固定命令，无 `--key`/`--source`；外部共享工具面带 `account`/`role` 参数和 `wemind_account_list`，不能派发/恢复/结束，但可调用 `wemind_task_handoff` 移交本地会话；不再自动挑唯一运行的账号，旧参数启动直接报错。
4. `wemind control-mcp print-config` 只输出固定 hub HTTP 配置或固定 stdio 命令，不再依赖 daemon 运行和随机端口，也不再支持 `--key`。
5. `wemind login` 新增 `--default` / `--no-default`；登录第二账号时交互询问默认账号；`wemind set-default <key|label>` 成为正式命令；删除默认账号按 `addedAt` 接替并提示。
6. 新增环境变量 `WEMIND_CONTROL_HUB_PORT`；`WEMIND_CONTROL_MCP=0` 额外禁止 hub 自动启动。
7. 升级后需重新运行 `wemind control-mcp install --agent <名>`（或按 `print-config` 更新外部配置）以获得固定入口；旧 `--key`/`--source` 配置不兼容，不自动改现有外部配置文件。

## 7. 测试计划

- **core 账号**：首个账号自动默认；`setDefaultKey`；删除默认按 `addedAt` 接替、删最后一个默认置空；注册表排序与旧数据兼容。
- **CLI 账号流程**：登录第二账号交互 y/n（用可注入输入模拟）、`--default`、`--no-default`、两者同时报错、非交互输出；删除默认提示；`set-default` 接受 key/label、重名报错；`list` 的 `[默认]`。
- **工具目录共用**：daemon 与 hub 的工具名/描述/schema 一致性；账号无关工具在 hub 与 daemon 输出一致；hub 工具不出现 `account` 给下游。
- **hub 路由**：显式 key/label、label 重名、默认账号、无账号、默认 daemon 未运行、显式账号 daemon 未运行、daemon 重启后恢复、下游错误透传、不跨账号重试；`wemind_account_list` 字段与 running 状态。
- **stdio 模式**：固定命令；内部 role+account 时列表按角色过滤且无 `account`/`wemind_account_list`；外部共享工具面列表全量、按 `account`/`role` 判权（仅 brain 可派发/恢复/结束，handoff 允许 brain 与外部本地 Agent）；不要求 hub 进程运行。
- **hub HTTP 服务**：`/mcp` 无 token 401、错 token 401、`WEMIND_CONTROL_AUTH=0` 仍要求 token；Host/Origin 校验；`/health`；多账号调用；token 重启复用；持久端口；端口冲突报错；单实例；wrapper 崩溃重拉、连续崩溃停止、稳定期清零；`hub stop` 清理。
- **配置**：`install` 写固定 hub HTTP 配置（无 `--key`）；`status` 对旧条目报过期不修改；`print-config` HTTP/stdio 两种形态；`managed` 自动写固定 stdio 条目（带角色/账号环境变量）；brain/worker 不依赖 `--key`。
- **生命周期**：`start`/`daemon` 拉起 hub；hub 启动失败只告警；`rebuild`/`upgrade` 在 hub 运行时停启、未运行时 rebuild 拉起、`--no-restart` 不拉起；`restart --detach` 覆盖 hub；`WEMIND_CONTROL_MCP=0`。
- **端到端**：两个假账号 daemon + hub，从外部 MCP 客户端用 `account` 调 `wemind_whoami`/任务工具验证落到正确账号；未传 account 落在默认账号；切换默认后生效。
- 按硬约束 7 为回合无关（本次不涉及回合共享行为）；受影响的现有测试全部更新，`npm run verify` 通过。

## 8. 文档与同步清单

- 新增本设计文档；`docs/README.md` 和 `llms.txt` 的设计文档列表登记。
- `docs/接入方案/接入-控制-MCP.md`：hub 固定入口、token、账号参数、固定 stdio、角色权限与迁移步骤（重跑 install）。
- `docs/使用指南/命令参考.md`：`control-mcp hub ...`、`set-default`、`login --default/--no-default`、`print-config` 新输出、`proxy` 两种模式。
- `docs/使用指南/配置项参考.md`：默认账号规则、影响范围、`WEMIND_CONTROL_HUB_PORT`、`WEMIND_CONTROL_MCP=0` 对 hub 的作用。
- `docs/功能手册/` 相关章节（安装与账号、常驻与运维、功能清单）和章首「最后核对」日期。
- `docs/repowiki/`（02 架构、05 daemon、10 部署与运维、11 开发指南如涉及）、`docs/ai/代码地图.md`、`docs/ai/硬约束.md`（仅当约束变化才改）。
- `docs/发布与变更记录/CHANGELOG.md`：兼容性变化和升级步骤。
- `docs/设计文档/控制MCP-本地控制面设计与实现.md`：补充指向本设计的说明（避免两份现行设计矛盾）。
- 检查 `scripts/check-docs.mjs` 等文档守卫需要的新条目/格式。

## 9. 实施顺序（讨论确认后）

1. core 账号：默认账号接替顺序、`setDefaultKey` 相关调整与测试；CLI `set-default`、`login` 参数与提示、`delete` 提示。
2. 工具目录抽取（catalog + 账号无关工具处理器）并让现有 daemon 控制服务改用它，确保行为不变、现有测试通过。
3. hub 共享路由与 stdio hub 模式（解析、转发、account_list、说明文案、错误处理）及测试。
4. hub HTTP 服务、状态/日志、单实例与 wrapper 守护、`control-mcp hub` 命令及测试。
5. 配置命令改版（install/status/print-config）、生命周期接入（start/daemon/restart/rebuild/upgrade）及测试。
6. 文档同步、CHANGELOG，运行 `npm run verify`。

## 10. 已确认事项

以下各项已经用户确认，按此实施：

1. **`wemind stop` 与 hub**：`wemind stop <账号>` 只停该账号，不动 hub；`wemind stop` 不带参数是停全部账号（停止整个 WeMind），连 hub 一起停。`wemind start`/`daemon`/`restart` 按第 4.8 节确保 hub 运行。
2. **hub 鉴权**：不允许 `WEMIND_CONTROL_AUTH=0` 关闭 hub 鉴权，hub 始终校验 Bearer；该环境变量只影响账号内控制服务。
3. **登录默认账号提示**：只对第二个及以后新登录（非重复）账号提示；`wemind adopt` 不提问；首个账号自动默认。
4. **`account` 参数**：按 key 优先，label 唯一匹配才接受；重名要求传 key。
5. **`control-mcp install`**：只写固定 hub HTTP 配置，自动确保 hub 启动以生成 token 和固定地址，失败则报错不写配置；不接受 `--key`。
6. **默认端口**：固定 `8777`（W/M 的 ASCII 码拼成），可用 `WEMIND_CONTROL_HUB_PORT` 配置；多个 `WEMIND_HOME` 共用同一端口时需各自配置不同端口，不做随机分配。
7. **旧配置迁移**：不自动改；旧 `--key`/`--source` 配置启动报错，`status` 标记过期并提示重跑 `install` 或按固定命令更新。
````
