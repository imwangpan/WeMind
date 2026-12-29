# 控制 MCP 多账号与默认账号设计

> 最后核对：2026-12-28
> 范围：控制 MCP 的多账号统一入口（全局 hub 服务 + stdio proxy）、默认账号规则与登录/删除流程、相关 CLI 与配置命令
> 状态：已实施（2026-12-28）
> 结论：控制 MCP 的账号内 HTTP 服务保持不动，新增一个全局控制 MCP hub 服务作为固定入口；外部 MCP 配置默认指向 hub，调用时用 `account` 参数选账号，不传走默认账号；stdio 外部 proxy 共用同一套路由逻辑。brain/worker 继续按当前账号钉死直连，不受影响。默认账号改为「第一个登录的账号自动成为默认；登录第二个及以后账号时询问是否切换；删除默认账号时按加入时间接替」。同时把控制 MCP 工具目录抽出来共用，避免 daemon 与 hub 两份定义漂移。

## 1. 现在是怎么跑的

### 1.1 账号与默认账号

- 账号注册表是数据根目录的 `accounts.json`（`packages/wechat-ilink-core/src/store/accounts.ts`）。数据根 `WEMIND_ROOT` 默认 `~/.wemind`，可用 `WEMIND_HOME` 覆盖。
- 每个账号的数据放在 `<数据根>/<key>/`，key 是账号哈希；label 是用户可见名，可以重复或改。`listAccounts()` 按 `addedAt` 排序。
- `registerAccount(meta)` 在注册表还没有默认账号时，把第一个注册的账号设为默认（`if (!reg.default) reg.default = meta.key`）。目前登录成功后的输出只写「登录成功」，不说明默认账号是谁、也不询问是否切换。
- `getDefaultKey()`：注册表 `default` 对应的账号还在就返回它，否则返回第一个账号的 key。当前没有显式改默认的命令行入口（`wemind set-default` 在功能清单里出现过，但 `manage.ts` 没有这个子命令，实际缺少）。
- `unregisterAccount(key)` 删除默认账号时，把 `reg.default` 设为剩余账号里注册表对象键的第一个，不是按 `addedAt` 最早的那个。
- `pickKey(sel)`（`packages/wechat-daemon/src/cli/cli-context.ts`）是各命令没指定账号时的取账号顺序：环境变量 `WECHAT_ACCOUNT` → 环境变量 `WECHAT_DATA_DIR` 的目录名 → `getDefaultKey()` → 都没有就报错。CLI 里几十处调用都依赖它。
- TUI 初始选中的是列表第一个账号（`apps/tui/internal/api/discover.go` 将默认账号排第一，`apps/tui/internal/ui/model.go:1184` 取 `m.accounts[0]`）。

### 1.2 控制 MCP 是谁在提供、怎么连

- **每个账号的 daemon 内**都跑一个本地 HTTP 控制服务：`packages/wechat-daemon/src/daemon/boot/index.ts:512-513` 调 `startControlMcpServer()`（`packages/wechat-daemon/src/control-mcp/server/server.ts:165`）。它绑 `127.0.0.1`，端口由 `WEMIND_CONTROL_PORT` 决定（默认 0，随机端口），每次启动生成随机 token，把地址和 token 写进该账号目录的 `control-mcp.json`（`control-mcp/server/runtime.ts`）。端点包括 `/mcp`、`/health` 和任务 API，带 Host/Origin 校验和 Bearer 鉴权。控制服务启动失败只告警，不影响 daemon 正常收消息。
- **stdio 代理**：`wemind control-mcp proxy [--key <账号>] [--source ...]`（`packages/wechat-daemon/src/cli/subcommands/cli-control-mcp.ts`）在本地起一个 MCP stdio 服务，再通过 `connectBackend()`（`control-mcp/client/proxy.ts`）连到某个账号 daemon 的 HTTP 控制服务，把 `tools/list` 和 `tools/call` 原样转发。没传 `--key` 时，它调用 `resolveAccountDataDir()`（`control-mcp/client/proxy-backend.ts`）自动发现：扫正在运行的账号，多个就报错，只有一个就选它，否则退回默认账号。
- **HTTP 配置**：`control-mcp print-config` 输出 `{type:"http", url, headers:{Authorization}}`。不带 `--key` 时也要走上面的自动发现，读某个账号的 `control-mcp.json`；daemon 没运行就报错，因此输出出来的地址是随机端口、会随重启变化。
- **配置安装**：`control-mcp install --agent <名字>` 要求 Agent 是 `mcpDelivery: "config"` 且处于 `direct` 模式（`managed` 由 daemon 自动写副本）。它用 `pickKey(keySelector)` 选账号，然后在生成的 MCP 条目里写死 `--key <账号>`。`status` 比较 command/args/env 判断条目是否过期。
- **brain 与 worker**：daemon 注入给大脑/worker 的控制 MCP 条目由 `agents/managed/mcp-brain.ts` 的 `controlBrainConfigEntry()` 生成，带 `--key`（或由环境变量 `WECHAT_ACCOUNT` 钉死），进程里还带指向账号目录的 `WECHAT_DATA_DIR`。所以它们调用的控制 MCP 天然是当前账号的。
- **目前没有全局控制服务**：账号级后台进程是 daemon、每账号的 `_watchdog` 守护进程和可选的 pm2 runner。`wemind start`/`stop`/`restart` 不带参数都是全部账号，单账号操作带 key/label。

### 1.3 工具面

- 所有控制 MCP 工具注册在 `packages/wechat-daemon/src/control-mcp/server/tools.ts`（内存工具在 `server/memory-tools.ts`），schema 用 zod，`server/server.ts` 负责创建 MCP server、注册工具与指令。
- 工具分两类：
  - **账号相关的**：`wemind_whoami`、`wemind_daemon_status`、任务/收件箱/恢复/停止/附件工具、记忆工具。它们读写当前数据目录里的任务、记忆库或当前运行时状态。
  - **账号无关的**：`wemind_help`、`wemind_agent_guide`、`wemind_agent_spec`、`wemind_agent_list`、`wemind_agent_check`。实现只依赖 CLI 入口、Agent 定义目录（`<数据根>/.agents/` 是整机共享的）和定义校验逻辑。
- `control-mcp/shared/instructions.ts` 有 `CONTROL_MCP_GUIDE` 和 `WORKER_CONTROL_MCP_GUIDE` 两份说明，用于 MCP 初始化时的 `instructions`、`wemind_help` 工具结果和 `wemind control-mcp instructions` 命令。里面没有多账号说明。
- 现有外部调用方（例如 pi 的 `mcp.json`）是 stdio 配置：`node .../cli.js control-mcp proxy --source brain --key 04d6b6c8e62a`。对「哪些账号存在、默认账号是谁、当前在调哪个账号」它只能靠 `wemind_whoami` 的返回猜。

### 1.4 现状问题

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

| 话题                        | 决定                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 外部 MCP 用 HTTP 还是 stdio | 两种都要支持；HTTP 用固定入口，stdio 外部代理也给不含 key 的多账号模式                                                   |
| 多账号入口放哪              | 放宽原则 3 后选 B 方案：独立全局 hub 服务，不放某个账号 daemon 里（单点），也不放某账号的 watchdog（生命周期跟着账号走） |
| 登录第二账号默认账号询问    | 默认答案否 `[y/N]`；支持 `--default` / `--no-default`；非交互终端不提问，只打印当前默认并提示 `wemind set-default`       |
| `account` 参数值            | 接受账号 key 或 label（label 能唯一匹配才有效，重名要求传 key）                                                          |
| 旧的外部配置                | 不自动改文件；`control-mcp status` 标为过期并提示重新 `install`；`print-config` 需重新生成                               |
| brain/worker                | 保持 `--key` 钉死当前账号，不走 hub，不经过账号解析                                                                      |

## 3. 方案比较与选择

| 方案                       | 做法                                                        | 优点                                                              | 缺点                                                                                               |
| -------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A：账号 daemon 兼任 hub    | 某个账号 daemon 额外监听固定端口，代理到其它 daemon         | 不新增进程                                                        | 谁抢到端口谁当 hub；该账号 daemon 重启/退出会导致其它账号的 hub 入口不可用；端口归属和错误处理混乱 |
| B：独立全局 hub 服务       | 新增一个单例 hub 进程，账号 daemon 只作为下游目标，原样保留 | 生命周期独立于账号；固定地址+持久 token；状态清晰；崩了能单独自愈 | 多一个后台进程与一套启停管理                                                                       |
| C：每账号独立遵循端口/配置 | 每个账号 daemon 监听固定端口，外部配置切换地址              | 无新进程                                                          | 每个 Agent 配置仍要写死账号，无法用 `account` 参数切换，没解决核心需求                             |

选 **B**。它满足「外部一份配置、调用时用参数选账号」，又不动 brain/worker 已用的账号内直连路径。账号 daemon 的 `startControlMcpServer()` 保留为下游目标，不要求端口固定。

## 4. 总体设计

```
                      ┌──────────────────────────────┐
外部 Agent (HTTP) ───▶│ 全局控制 MCP hub（单实例）    │
                      │ 127.0.0.1:8777/mcp             │
                      │ 固定 token；工具目录共用        │
                      └───────┬──────────────┬────────┘
                              │ 按账号路由     │ 本地执行账号无关工具
                              ▼              ▼
                  账号 daemon 控制服务     help / agent_* / account_list
外围 Agent (stdio) ─▶ wemind control-mcp proxy（无 key）
                      └─ 复用同一套 hub 路由逻辑（不经过 hub 进程）

brain / worker ──────▶ wemind control-mcp proxy --key <当前账号>
                      └─ 钉死模式：直连当前账号 daemon 控制服务（现状不变）
```

### 4.1 账号解析规则

统一规则：**显式指定优先，否则默认账号，不自动回退到其它账号。**

- 显式 `--key <值>` 或工具的 `account` 参数：先按 key 精确匹配（key 为 16 位十六进制），不中再按 label 匹配且必须唯一；找不到或重名报错并列出可用账号。不接受空字符串当"选默认"。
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

- 新增 `control-mcp/shared/tool-catalog.ts`：集中定义每个工具的元数据（name、description、参数 zod shape、是否账号相关、处理函数所在模块）。daemon 的 `server/tools.ts` 与 hub 都从目录构建 `tools/list`；账号无关工具（help/agent_guide/agent_spec/agent_list/agent_check）的处理器抽到 `control-mcp/shared/account-free-tools.ts`，两边直接共用。
- **账号内 daemon**：`tools/list` 与调用参数保持现状，不出现 `account` 参数（brain/worker 无感）。
- **hub 工具面**：
  - 账号相关工具：在原参数上追加可选 `account: string`（描述：账号 key 或 label，不传走默认账号），其余 schema 不变。
  - 新增 `wemind_account_list`：无参数，本地执行，返回 `{ default: string | null, accounts: [{ key, label, default, running }] }`（`running` 表示该账号 daemon 是否在运行；不暴露 token）。
  - 账号无关工具：原样保留，由 hub 本地执行，不需要 `account` 参数，也不要求任何 daemon 在运行（`wemind_help` 在 hub 下返回多账号版说明）。
- **调用转发**：hub 解析 `account` → 解析目标账号 runtime（<账号目录>/control-mcp.json）→ 去掉 `account` 字段后调用目标 daemon 的 `tools/call`。每次调用重新读取 runtime 文件，不缓存跨请求连接（本地开销很小，避免 daemon 重启后持有旧端口/旧 token）；连接失败时用健康检查区分「未运行」和「不响应」，再映射成上面的明确错误。不静默跨账号重试。
- 账号相关工具在 hub 与 daemon 执行的是同一份逻辑（都落在 daemon），hub 不直接读任务/记忆数据。
- 多账号说明：工具结果里的任务编号、`from_task_id` 都是目标账号范围内的编号；切换账号后要先重新查任务列表。这句写进 hub 的 `instructions` 和 `CONTROL_MCP_GUIDE` 的多账号章节。

### 4.3 全局控制 MCP hub 服务

**文件**：`packages/wechat-daemon/src/control-mcp/hub/`

- `service.ts`：HTTP 服务，复用现有 Host/Origin 校验、Bearer 比较和 StreamableHTTP 请求处理逻辑（这些从 `control-mcp/server/server.ts` 抽成共享函数，不复制）。新端点：
  - `POST /mcp`：hub 的 MCP 端点，支持 `initialize`、`tools/list`、`tools/call`，指令用 hub 版说明。
  - `GET /health`：返回 `{ ok: true, role: "hub", protocol: 1, version, pid }`，不返回 token 和账号信息；用于状态检查。
- `router.ts`：账号解析、runtime 解析、调用转发、`wemind_account_list` 数据。
- `hub-tools.ts`：从 `tool-catalog.ts` 构建 hub 版 `tools/list` 和 `tools/call` 分发。
- `instructions.ts`：`CONTROL_MCP_GUIDE` 增加多账号章节；hub 初始化返回这一版。brain/worker 仍用 `WORKER_CONTROL_MCP_GUIDE`。
- `state.ts`：hub 配置文件读写。
- 启动与守护逻辑放 `cli/subcommands/control-hub.ts`（或 `cli/subcommands/cli-control-mcp.ts` 的 hub 分支），沿用现有 watchdog wrapper 模式（参考 `cli/subcommands/run/watchdog-runner.ts`）。

**配置文件与 token**：`<WEMIND_ROOT>/control-hub.json`，权限 0600，原子写。

```json
{
  "protocol": 1,
  "url": "http://127.0.0.1:8777/mcp",
  "port": 8777,
  "token": "<首次启动生成的随机值，重启复用>",
  "pid": 12345,
  "version": "x.y.z",
  "startedAt": "2026-..."
}
```

- 端口：默认 `8777`（取自 WeMind 首字母 W、M 的 ASCII 码 `87`、`77` 拼成，也避开了 Windows 动态端口段；已实测本机未被占用），可用 `WEMIND_CONTROL_HUB_PORT` 覆盖。被占用时报错并写日志，不自动换随机端口（要保证 URL 固定）。
- token：首次启动生成一次，持久化；hub 重启、账号增删、daemon 重启、升级都不换。只有删掉 `control-hub.json` 或显式重新生成才会变（后续如需可加 `hub reset-token`，本次不做）。
- hub 是「按数据根」的单实例：一个 `WEMIND_ROOT` 一个 hub；同机多个数据根共用默认端口会冲突，需要各自设 `WEMIND_CONTROL_HUB_PORT`。
- 日志写 `<WEMIND_ROOT>/logs/control-hub.log`，沿用滚动日志工具。

**鉴权**：hub 始终要求 `Authorization: Bearer <token>`（即使设了 `WEMIND_CONTROL_AUTH=0` 也不关闭；`WEMIND_CONTROL_AUTH=0` 继续只作用于账号内 daemon 控制服务）。仍做 Host/Origin 校验，只绑 `127.0.0.1`。

**守护与单实例**：

- wrapper 进程守护 hub 子进程：崩溃后约 5 秒重拉；5 秒内连续崩溃到上限（沿用现有 watchdog 的连续崩溃阈值）就停止并记录日志；稳定运行超过阈值后清零计数。
- 单实例判断看 `control-hub.json` 的 pid 是否存活且进程身份匹配（用 `shared/process/proc-identity.ts` 的标记判断）；已有一个在跑时再启动直接提示并返回。
- 子进程和 wrapper 用独立进程组/detached 方式启动，停的时候按现有杀树工具一起停；`hub stop` 清理 pid 状态（token 和端口配置保留在文件里）。

**CLI 命令**（挂到 `wemind control-mcp` 下，帮助文本同步）：

- `wemind control-mcp hub start`：未运行则拉起，已运行提示并成功返回（幂等）。
- `wemind control-mcp hub stop`：停 wrapper、hub 子进程，清运行态；未运行也正常提示。
- `wemind control-mcp hub status [--json]`：是否运行、pid、URL、版本、端口、默认账号 key（不打印 token）。
- `wemind control-mcp hub restart`：停后重新拉起。注意如果用户在重启自己所在运行链上，按硬约束 18 使用延迟重启机制，不直接杀自己。
- `WEMIND_CONTROL_MCP=0` 时，`wemind start`/`wemind daemon` 不自动拉起 hub，`hub start` 提示已被禁用；`hub status` 仍可查看。

### 4.4 外部 stdio proxy

`wemind control-mcp proxy` 分两种模式，按优先级判定：

1. **钉死模式**：传了 `--key`，或环境有 `WECHAT_ACCOUNT` / `WECHAT_DATA_DIR`（brain/worker 进程环境）。行为与现在完全一致：直连指定账号/数据目录的控制服务，不看默认账号、不暴露多账号工具面。外部 Agent 若想钉死某个账号，可以继续这样配。
2. **hub 模式**：没有以上任何信息。stdio 服务直接使用 `control-mcp/hub/router.ts` + `hub-tools.ts` 构建多账号工具面（有 `account` 参数和 `wemind_account_list`），**不依赖 hub 进程是否运行**（自己按账号读 runtime 转发），也不需要 hub token。

无论是通过 hub 服务（HTTP）还是 stdio hub 模式，工具列表、参数、返回、错误文案都来自同一套代码。

### 4.5 配置安装、打印与状态

- `control-mcp install --agent <名字>`：
  - 不带 `--key`：生成 hub 版 HTTP 配置 `{ type: "http", url: "http://127.0.0.1:8777/mcp", headers: { Authorization: "Bearer <token>" } }`。如果 `control-hub.json` 还不存在，先触发一次 `hub start` 以生成固定 token 和端口（拉起 hub 成功后读取文件写入配置，失败则报错不写配置）。
  - 带 `--key`：仍生成钉死该账号的条目（现状）。
  - `managed` 模式仍自动写副本，不需要用户操作；`mcpDelivery` 不是 `config` 的 Agent 明确报错（现状）。
- `control-mcp status --agent <名字>`：比较条目与期望值。旧的「带 `--key` 的外部配置」或「旧随机端口 HTTP 配置」不再匹配时显示「已过时」，提示重新运行 `install`；不自动改用户配置。
- `control-mcp print-config`：
  - 默认 `--http` 且不带 `--key`：输出 hub 固定地址和 token（不需要任何 daemon 在运行；hub 还没启动过时先确保 hub 启动或提示先运行 `hub start`，实现时统一为自动确保启动一次）。
  - `--stdio` 且不带 `--key`：输出 hub 模式的 stdio 命令（`control-mcp proxy`，无 `--key`）。
  - 带 `--key`：仍输出该账号钉死配置（HTTP 需要该账号 daemon 在运行，现状不变）。
- `control-mcp install --agent` 对 hub 条目是否需要检查 hub 在运行？不需要，hub 由 `wemind start`/开机自启拉起；配置写入失败才是错误。

### 4.6 brain / worker 保持钉死

- `controlBrainConfigEntry()` / `controlBrainEntry()` 生成的条目始终带 `--key <当前账号 key>`；managed 写副本时必须显式传当前账号 key（不只依赖环境变量回落），取不到 key 视为错误，绝不生成无 key 的 hub 版条目。
- worker 同理。它们的 `WEMIND_CONTROL_ROLE`、`WECHAT_DATA_DIR` 保持不变。
- 账号内 daemon 的 `startControlMcpServer()` 端口、token、端点、工具 schema 不变，只是工具注册改从共用目录构建（输出等价）。

### 4.7 默认账号机制

**注册第一个账号**：`registerAccount` 现有的「首个账号自动成为默认」保留，登录输出追加一行说明：已设为默认，以及默认账号影响什么（简短一行 + 文档指引）。

**登录新账号（已有默认账号时）**：

- 在 `cli-login.ts` 登录成功、注册账号之后、可选自动启动之前处理。
- 交互终端（stdin/stdout 都是 TTY）：输出当前默认账号 `当前默认账号：<label>（<key>）`，询问 `是否把刚登录的 <label> 设为默认账号？[y/N]`，默认否。回答 y 才调 `setDefaultKey(newKey)`。
- 命令行带 `--default`：直接设为默认，不提问；带 `--no-default`：保持原默认，不提问。两个同时传报错。
- 非交互终端：不提问，打印当前默认账号和一行提示 `要切换默认账号运行 wemind set-default <key|label>`。
- `wemind login` 已有参数解析在 `cli/manage.ts`，把 `--default` / `--no-default` 加进 login 的用法说明。

**显式切换**：新增 `wemind set-default <key|label>` 子命令（`manage.ts` 里接 `setDefaultKey(resolveKey(...))`），输出新的默认账号；`wemind list` 继续用 `[默认]` 标记。

**删除账号**：

- `unregisterAccount` 删除的是默认账号时，默认改为剩余账号里 `addedAt` 最早的那个；没有剩余账号则默认置空。返回结果让 `wemind delete` 能打印接替提示：`默认账号已改为 <label>（<key>）` 或 `已没有账号，默认账号置空`。
- 删除非默认账号不影响默认。

**默认账号影响范围（写进文档并告诉用户）**：

- `wemind` CLI 里所有需要账号但没指定的命令（`pickKey` 链路）：start/stop/restart 单账号省略、log、config、login 时相关命令、`control-mcp install` 不带 `--key` 等。
- 外部控制 MCP（hub / stdio hub 模式）不传 `account` 时调用的账号。
- TUI 启动时默认选中的账号。
- 不影响：显式指定了账号的命令或外部调用；指定了 `--key` 的钉死配置；brain/worker；`wemind start/stop/restart` 不带参数时仍然是全部账号；每个账号的数据隔离和 `accounts.json` 结构。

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
| 旧外部配置                         | 升级后继续可用（旧 `--key` 生效），但 `status` 标记过期，提示重跑 `install`；不会自动修改           |

## 6. 兼容性与对外变化

会进入 CHANGELOG 的用户可见变化：

1. 新增 `wemind control-mcp hub start|stop|status|restart` 和全局固定入口（默认 `http://127.0.0.1:8777/mcp`，持久 token）。
2. 外部 MCP 默认配置改为指向 hub；`wemind control-mcp install --agent <名>` 不带 `--key` 时写入 hub 配置，不再写 `--key`。
3. 外部 stdio `wemind control-mcp proxy` 不带 `--key` 且环境无账号信息时，成为多账号工具面（新增 `account` 参数和 `wemind_account_list`），不再自动挑唯一运行的账号；旧版自动发现行为只有显式 `--key`/账号环境变量钉死才保留。
4. `wemind control-mcp print-config` 不带 `--key` 输出 hub 固定地址，不再依赖 daemon 运行和随机端口；带 `--key` 仍输出账号钉死配置。
5. `wemind login` 新增 `--default` / `--no-default`；登录第二账号时交互询问默认账号；`wemind set-default <key|label>` 成为正式命令；删除默认账号按 `addedAt` 接替并提示。
6. 新增环境变量 `WEMIND_CONTROL_HUB_PORT`；`WEMIND_CONTROL_MCP=0` 额外禁止 hub 自动启动。
7. 升级后需重新运行 `wemind control-mcp install --agent <名>`（或按 `print-config` 更新外部配置）以获得 hub 版配置；不自动改现有外部配置文件。

## 7. 测试计划

- **core 账号**：首个账号自动默认；`setDefaultKey`；删除默认按 `addedAt` 接替、删最后一个默认置空；注册表排序与旧数据兼容。
- **CLI 账号流程**：登录第二账号交互 y/n（用可注入输入模拟）、`--default`、`--no-default`、两者同时报错、非交互输出；删除默认提示；`set-default` 接受 key/label、重名报错；`list` 的 `[默认]`。
- **工具目录共用**：daemon 与 hub 的工具名/描述/schema 一致性；账号无关工具在 hub 与 daemon 输出一致；hub 工具不出现 `account` 给下游。
- **hub 路由**：显式 key/label、label 重名、默认账号、无账号、默认 daemon 未运行、显式账号 daemon 未运行、daemon 重启后恢复、下游错误透传、不跨账号重试；`wemind_account_list` 字段与 running 状态。
- **stdin hub 模式**：无 key 时列表带 `account` 和 `wemind_account_list`；两个账号默认切换后路由正确；钉死模式仍有旧工具面且不读默认；无 key 时不要求 hub 进程运行。
- **hub HTTP 服务**：`/mcp` 无 token 401、错 token 401、`WEMIND_CONTROL_AUTH=0` 仍要求 token；Host/Origin 校验；`/health`；多账号调用；token 重启复用；持久端口；端口冲突报错；单实例；wrapper 崩溃重拉、连续崩溃停止、稳定期清零；`hub stop` 清理。
- **配置**：`install` 无 key 写 hub 配置、带 key 保持钉死；`status` 对旧条目报过期不修改；`print-config` 三种形态；`managed` 自动写仍带 `--key`；brain/worker 条目始终带 `--key`。
- **生命周期**：`start`/`daemon` 拉起 hub；hub 启动失败只告警；`rebuild`/`upgrade` 在 hub 运行时停启、未运行时 rebuild 拉起、`--no-restart` 不拉起；`restart --detach` 覆盖 hub；`WEMIND_CONTROL_MCP=0`。
- **端到端**：两个假账号 daemon + hub，从外部 MCP 客户端用 `account` 调 `wemind_whoami`/任务工具验证落到正确账号；未传 account 落在默认账号；切换默认后生效。
- 按硬约束 7 为回合无关（本次不涉及回合共享行为）；受影响的现有测试全部更新，`npm run verify` 通过。

## 8. 文档与同步清单

- 新增本设计文档；`docs/README.md` 和 `llms.txt` 的设计文档列表登记。
- `docs/接入方案/接入-控制-MCP.md`：hub 固定入口、token、账号参数、stdio hub 模式、brain/worker 钉死说明、迁移步骤（重跑 install）。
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
5. **`control-mcp install` 不带 `--key`**：自动确保 hub 启动以生成 token 和固定地址，失败则报错不写配置。
6. **默认端口**：固定 `8777`（W/M 的 ASCII 码拼成），可用 `WEMIND_CONTROL_HUB_PORT` 配置；多个 `WEMIND_HOME` 共用同一端口时需各自配置不同端口，不做随机分配。
7. **旧配置迁移**：不自动改；`status` 标记过期，提示重跑 `install`/重新生成配置。
