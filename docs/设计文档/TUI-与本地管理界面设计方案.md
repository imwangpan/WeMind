# 本地 TUI 与 Web 管理界面设计方案

> 状态：方案已确认（2026-12-04），端口已定；阶段 1（本地 API + 数据层）、TUI 运维面板、视觉改版、npm 全局分发与 `wemind upgrade` 已实现；发布前需先创建 npm 包并跑通 beta。
>
> 范围：TUI 运维面板（本机运维，含停止/重试、结构化配置编辑、命令面板）→ Web 管理界面（后续）；TUI 对话面板与桌面壳只做架构预留。
>
> 关联：[AGENTS.md](../../AGENTS.md)、[代码地图](../ai/代码地图.md)、[硬约束](../ai/硬约束.md)、[控制 MCP 设计](控制MCP-本地控制面设计与实现.md)、[本地双入口](../机制与协议说明/本地双入口-命令派发与查看回复.md)。

## 1. 结论先行

1. **WeMind 需要一个本地管理界面，但不需要再做一个聊天客户端。** 微信已经是聊天入口；缺口是“看状态、看任务、看日志、排障”。
2. **daemon 是唯一服务，TUI/Web 都是客户端。** 不给 TUI 单独开一套文件解析，也不让 TUI 直接读 daemon 内存；TUI 运维面板直连所有已登记账号的 daemon，在 TUI 内聚合。
3. **daemon 内新增本地 HTTP API**：本期提供读取、停止/重试和结构化配置修改；Web 复用同一套 API。
4. **TUI 框架已确认：Bubble Tea v2（Go）**，性能和后续对话面板更好；代价是 Go 工具链、平台包、安装器。
5. **原生 TUI 走 npm 全局安装，仍按需**：CLI 默认不依赖 TUI；发布 `@wemind/tui` 元包 + 5 个平台包。TUI 独立版本，只声明最低 CLI 版本；`wemind tui install` 装最新 TUI，再校验 CLI 是否满足下限。
6. **Web 管理界面在 TUI 运维面板后做**；Web 以后也按全局包处理，具体等 Web 方案再定。
7. **阶段 1 与 TUI 运维面板已落地。** 本地 API 与数据层在 `packages/wechat-daemon/src/ui-api/`；TUI 在 `apps/tui/`（Go + Bubble Tea v2），已能读账号/任务/日志/配置、结构化编辑配置、执行停止/重试，并带命令面板和鼠标/方向键导航；API 契约在 `packages/ui-contract/`，TUI/Web 共用；后续接 Web。

## 2. 背景

WeMind 现在有三类入口：

| 入口               | 能做什么                       | 缺口                                           |
| ------------------ | ------------------------------ | ---------------------------------------------- |
| 微信               | 聊天、派任务、收结果           | 不适合看长日志、表格、配置                     |
| CLI（31 个子命令） | 账号、daemon、任务、配置、日志 | 命令多，排障要记参数；`wemind log` 不能 follow |
| 控制 MCP           | 查任务、派活、续跑、结束       | 面向 agent；没有 daemon 总览、日志、配置       |

真实痛点不是“不能聊天”，而是：

- 任务状态分散在 `tasks.json`、`task-state.json`、进程池内存里；
- 日志在 `daemon.log`，没有时间戳，不能持续跟踪；
- 配置分散在多个 JSON、agent 定义、MCP 配置里；
- 出问题时用户不知道该跑哪条命令；
- 以后要给普通用户用，不能要求他们背 31 个命令。

所以 UI 的第一定位是**本机运维面板**，不是聊天窗口。

## 3. 已确认的约束

| 约束     | 结论                                                          | 对设计的影响                                                        |
| -------- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| 使用范围 | 只给用户本机自己用                                            | 不做多用户、远程访问、账号体系；安全按本机防误触设计，不按公网      |
| 顺序     | 先做 TUI 运维面板，再做 Web 管理界面                          | 桌面壳后置；对话面板只预留                                          |
| 范围     | TUI 运维面板含读取、停止/重试、结构化配置编辑；对话面板只预留 | 运维面板不实现聊天/回合注入；配置只改白名单字段，不直接写 JSON      |
| 发布     | npm 全局安装                                                  | `@wemind/tui` 元包 + 平台包；`wemind tui install` 等价于 `npm i -g` |
| 框架     | Bubble Tea v2（Go）                                           | 性能、组件和后续对话面板都合适                                      |
| 升级     | TUI 启动时检查；`wemind upgrade` 统一升级                     | 停 daemon 后再替换全局包；不嵌套 npm                                |
| 流程     | 方案确认后再写代码                                            | 方案已确认；按第 13 节实施                                          |
| 数据访问 | daemon 持有的数据由 UI API 读写；本地只存非权威偏好           | 新增 TUI/Web 不直接读 JSON；离线业务数据只读；为数据库留接缝        |

## 4. 非目标

本期明确不做：

- 不做微信聊天替代品；不把历史消息、联系人、朋友圈搬进 TUI。
- 不做远程访问、局域网共享、多用户登录。
- 不做桌面壳（Electron/Tauri）和系统托盘。
- 不做多账号并排详情和同时写操作；TUI 运维面板可以列出所有已登记账号，详情一次看一个账号，写操作只作用于当前选中的账号。
- 不做原始 JSON 编辑和任意配置文件写入；配置页只改白名单字段（agent/model/worker/replyStyle/delegation/homeMode），任务停止/重试必须二次确认。
- 不做对话面板的聊天功能；只预留 API 和数据边界。

## 5. 现状与设计影响

| 现状                                           | 位置                                                    | 影响                                            |
| ---------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------- |
| 没有数据层，CLI 子命令各自读文件/走桥/起子进程 | `cli/manage.ts`、`cli/subcommands/*`                    | 不能直接给 TUI 复用；先抽只读服务               |
| 控制 MCP 是唯一的 HTTP 服务，但只做 MCP        | `control-mcp/server/server.ts`                          | 不能把 REST 混进 MCP 通道；新开本地 API         |
| 端口随机、token 写 `control-mcp.json`          | `control-mcp/server/server.ts:151`                      | 可复用“随机端口 + 0600 文件”的发现方式          |
| 没有事件总线                                   | —                                                       | 运维面板用 1 秒轮询；对话面板后续再加 SSE       |
| 任务状态一部分在磁盘、一部分在内存             | `tasks/task-manager.ts:143`、`tasks/worker-pool.ts:145` | API 在 daemon 进程内，才能拿到完整状态          |
| `wemind log` 不支持 follow                     | `cli/subcommands/cli-log.ts:2-3`                        | 运维面板先 tail + 轮询；日志已带 ISO 时间戳     |
| CLI 输出与 `process.exitCode` 耦合             | 25 处 `process.exitCode`、大量 `print()`                | 数据层不能调用 `cmd*`；要抽纯函数               |
| 单 bin、`files:["dist"]`、tsdown 单文件        | `packages/wechat-daemon/package.json`                   | TUI 要么动态 chunk，要么独立平台包              |
| 文档守卫严格                                   | `scripts/doc-impact.rules.mjs` 等                       | 新增命令/模块要同步命令参考、功能清单、代码地图 |

## 6. 总体架构

```text
                    ┌──────────────────────────────┐
                    │            daemon            │
  微信  ◄──────────►│  收消息 / 回合 / 任务 / 日志  │
                    │                              │
                    │  ┌────────────────────────┐  │
                    │  │ 本地数据层 (services)  │  │
                    │  └───────────┬────────────┘  │
                    │              │               │
                    │  ┌───────────▼────────────┐  │
                    │  │ 本地 HTTP API (127.0.0.1)│ │
                    │  └───────┬────────┬───────┘  │
                    └──────────┼────────┼──────────┘
                               │        │
                         ┌─────▼──┐  ┌──▼─────┐
                         │  TUI   │  │  Web   │
                         │ (客户端)│  │ (以后) │
                         └────────┘  └────────┘
```

原则：

- **daemon 是唯一服务**。TUI、Web、CLI、控制 MCP 都只是客户端。
- **TUI 运维面板直连所有账号的 daemon**。读 `accounts.json` + 每个账号的 `ui.json`，在 TUI 内聚合；不引入 hub。某个 daemon 没跑就显示离线，不影响其它账号。
- **TUI 不直接读文件**。否则任务状态、日志、配置的解析逻辑会有第二份，和 Web 再分叉一次。
- **API 在 daemon 进程内**。这样能同时看到磁盘状态和内存状态（任务表、进程池），不用另建状态同步。
- **运维面板先看后写**。读取屏先落地；停止/重试和配置编辑也在本期范围内，写操作必须二次确认或明确保存动作，避免误碰任务状态机/配置。

## 7. 数据层与本地 API

### 7.1 模块划分

在 daemon 的源码目录新增 ui-api 目录（计划，数据层阶段创建）：

```text
ui-api/
  server.ts          # HTTP server、生命周期、端口/token 文件
  auth.ts            # Bearer / cookie / Host / Origin
  routes.ts          # 路由表，JSON 错误格式
  services/
    overview.ts      # daemon、账号、大脑、任务计数、版本
    tasks.ts         # 任务列表、详情、停止/重试（运维面板）
    logs.ts          # tail、过滤、后续 SSE
    config.ts        # 配置摘要，敏感字段脱敏
    config-edit.ts   # 结构化配置修改（白名单字段）
  types.ts           # API DTO 与版本号
```

不新增 workspace 包。`ui-api` 属于 daemon 内部模块，跟 `control-mcp/` 平级。

### 7.2 数据层职责

| 服务                       | 输入       | 输出                                                          | 复用/改造                                                                     |
| -------------------------- | ---------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `getOverview(ctx)`         | 账号上下文 | daemon 状态、账号、大脑 agent/model、任务计数、版本、数据目录 | 复用 `readPid`、`brainRecord`、`readBrainState`；从 `cmdList()` 抽结构化      |
| `listTasks(ctx, filter)`   | 状态/数量  | 任务行（id、状态、标题、agent、耗时）                         | 从 `cli-task.ts:194` 的私有 `readTaskRows()` 抽出                             |
| `getTask(ctx, id)`         | 任务 id    | 详情、prompt、workspace、worker、最近输出                     | 复用任务存储与内存任务表                                                      |
| `tailLogs(ctx, n)`         | 行数       | 日志行、路径、是否截断                                        | 复用 `readLogTail()` `cli-log.ts:111`                                         |
| `getConfigSummary(ctx)`    | —          | 路径、agent、MCP、自启状态（脱敏）                            | 复用 config/agent 读取；不返回密钥                                            |
| `updateConfig(ctx, patch)` | 白名单字段 | 更新后的摘要、是否需重启                                      | 复用 `mergeBrainConfig`/`saveWechatSettings`/`writeHomeMode`；不接收原始 JSON |
| `stopTask(ctx, id)`        | 任务 id    | 操作结果                                                      | 运维面板；走现有任务停止语义                                                  |

约束：

- 服务函数不调用 `print()`，不设置 `process.exitCode`，不 `process.exit()`。
- 服务函数接收账号上下文（数据目录、key），不直接读全局 `~/.wemind`。
- 格式化留在 CLI/TUI；服务只返回结构化数据。
- 先只读；停止/重试的写操作走 daemon 内现有任务管理器，不另写一套状态机。
- TUI/Web 只通过 `/api/v1` 访问 daemon 数据，不直接读 `tasks.json`、`brain.json` 等文件；本地只保存非权威偏好。CLI 现有子命令不在本次迁移范围。

### 7.3 API 设计

| 方法    | 路径                           | 用途                 | 阶段 |
| ------- | ------------------------------ | -------------------- | ---- |
| `GET`   | `/api/v1/health`               | 存活、版本、是否就绪 | 本期 |
| `GET`   | `/api/v1/overview`             | 总览                 | 本期 |
| `GET`   | `/api/v1/tasks?status=&limit=` | 任务列表             | 本期 |
| `GET`   | `/api/v1/tasks/:id`            | 任务详情             | 本期 |
| `GET`   | `/api/v1/logs?tail=200`        | 日志 tail            | 本期 |
| `GET`   | `/api/v1/config`               | 配置摘要             | 本期 |
| `PATCH` | `/api/v1/config`               | 结构化配置修改       | 本期 |
| `GET`   | `/api/v1/tui-theme`            | 读取 TUI 主题        | 本期 |
| `PATCH` | `/api/v1/tui-theme`            | 保存 TUI 主题        | 本期 |
| `POST`  | `/api/v1/tasks/:id/stop`       | 停止任务             | 本期 |
| `POST`  | `/api/v1/tasks/:id/retry`      | 重试任务             | 本期 |
| `GET`   | `/api/v1/events`               | SSE 事件流           | 后续 |

统一响应：

```json
{ "ok": true, "data": {}, "version": 1 }
```

错误：

```json
{ "ok": false, "error": { "code": "TASK_NOT_FOUND", "message": "任务不存在" }, "version": 1 }
```

- API 版本放路径 `/api/v1/`，响应里再带 `version`，TUI 启动时检查。
- 不做 GraphQL；本期接口少，REST 足够。
- SSE 只在后续对话面板加；本期 1 秒轮询，简单、可测。

### 7.4 端口、token 与认证

- 绑定 `127.0.0.1`，默认端口 `0`（随机）；`WEMIND_UI_PORT` 可固定。推荐随机：多账号各自 daemon 不抢端口，TUI/Web 都从 `ui.json` 发现；需要固定书签/curl 时再用环境变量。
- 不做“固定端口 + 自动 +1”：多账号时第二个会变成不可预测的端口，配置和排障都更复杂；需要固定就用环境变量，并自己保证同一时间只有一个 daemon 使用该端口。
- 不预留 Web 端口；Web 需要单一入口时再单独设计 hub。
- `wemind ui --print-url` 打印当前 URL，方便手动访问。
- 启动后写 `<账号目录>/ui.json`（`0600`）：

```json
{
  "version": 1,
  "pid": 12345,
  "port": 54321,
  "token": "…",
  "startedAt": "2026-12-03T..."
}
```

- TUI 读 `ui.json`，请求带 `Authorization: Bearer <token>`。
- Web 以后用 `wemind ui` 打开 `http://127.0.0.1:<port>/?token=…`，一次性换 HttpOnly、SameSite=Strict cookie；API 不接受 query token。
- 仍然做 Host/Origin 检查：只允许 `127.0.0.1`/`localhost`，拒绝跨站 `Origin`；不返回 CORS 头。
- 只本机使用，不做 TLS；以后要 LAN 再单独设计，不在本期。

## 8. TUI 技术选型

### 8.1 已确认：Bubble Tea v2 + Lip Gloss + Bubbles

TUI 使用 **Bubble Tea v2 + Lip Gloss + Bubbles**：

- Go 单二进制，`CGO_ENABLED=0` 交叉编译，平台包简单；
- 组件覆盖运维面板需要的表格、列表、viewport、输入、帮助；
- 后续对话面板的聊天/流式输出有现成模型；
- 性能足够支撑高频刷新和长日志。

代码布局：

```text
apps/tui/
  go.mod
  cmd/wemind-tui/main.go
  internal/api/        # HTTP client、DTO、token 读取
  internal/ui/         # model、screens、components、styles
  internal/ui/..._test.go
```

构建：

```text
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o wemind-tui.exe ./cmd/wemind-tui
```

产物约 8–12MB；平台包压缩后约 3–5MB。

## 9. TUI 运维面板设计

### 9.1 信息架构

| 屏       | 内容                                                                                         | 操作                                   |
| -------- | -------------------------------------------------------------------------------------------- | -------------------------------------- |
| 总览     | daemon 状态、账号、大脑 agent/model、任务计数、版本、数据目录、自启状态                      | `r` 刷新                               |
| 任务     | 任务表：状态、id、标题、agent、耗时；筛选                                                    | `↑↓` 移动、`enter` 详情、`/` 筛选      |
| 任务详情 | 状态、prompt、workspace、worker、最近输出/日志                                               | `s` 停止、`r` 重试、`esc` 返回         |
| 日志     | `daemon.log` tail、时间/模块/等级颜色、自动换行、滚动条                                      | `PgUp/PgDn`、`e` 过滤、`p` 暂停        |
| 配置     | 分组列出可编辑字段与只读信息（worker model、数据目录、端口、文件路径，脱敏）；白名单字段编辑 | `↑↓` 选择、`enter` 编辑/切换、`r` 刷新 |
| 帮助     | 快捷键、命令、排障入口                                                                       | `?` 打开/关闭                          |

运维面板包含读取屏（总览/任务/详情/日志/配置/帮助）、停止/重试和结构化配置编辑。任务写操作必须二次确认，且只在任务确实处于可停止状态时出现；配置保存只提交白名单字段，改 brain/homeMode 后提示重启。

### 9.2 布局与交互

```text
[ WeMind ]  @wemind/cli 控制台 · v2.3.0
        ▦ 1 总览   ☰ 2 任务   ⚙ 3 配置   ≡ 4 日志
╭──────────────╮ ╭──────────────╮ ╭──────────────╮ ╭──────────────╮
│ 账号  2/2    │ │ 运行中  1    │ │ 等你回复  0  │ │ 待继续  1    │
╰──────────────╯ ╰──────────────╯ ╰──────────────╯ ╰──────────────╯

账号        状态     任务     大脑              运行
工作        ● 在线   1/2      pi/…              2h
生活        ■ 离线   -        -                 -
```

- 顶部是一行反白品牌徽标 `WeMind`，标语 `@wemind/cli 控制台` 同一行；终端字体大小改不了，用品牌底色块和上下留白做层级。
- 总览先放 4 张 KPI 卡片（账号在线/任务运行/等你回复/待继续），下面是账号表；任务页是筛选条 + 表格。
- 最小终端 80×24；窄屏优先缩短表格摘要，不隐藏主导航。
- CJK 宽度按 `runewidth` 处理；不要按字节数截断。
- 终端 resize 重新计算布局；退出/崩溃恢复光标和屏幕。
- 导航支持数字、左右方向键、Tab 和鼠标点击；滚轮滚动列表/日志；`j/k` 只保留为兼容别名。
- 主题用深/浅两套语义令牌；`t` 在自动/深色/浅色间切换，写入 `~/.wemind/tui.json`，下次启动沿用；`auto` 读终端背景色；`NO_COLOR` 时只留符号和文字。
- 默认图标用安全 Unicode，`WEMIND_TUI_ICONS=nerd` 时才用 Nerd Font 私用区图标。

### 9.3 刷新与错误

- 总览/任务：1 秒轮询；日志：1 秒 tail；请求重叠时跳过本轮。
- 命令面板/编辑态不暂停后台轮询；当前页面的旧数据保留，避免闪空。
- daemon 未运行：显示提示和 `wemind start`，不自动启动。
- API 版本不匹配：显示“TUI 与 daemon 版本不一致”，提示升级/重启。
- 请求失败：保留上一份数据，顶部显示错误和时间；不要清空屏幕。
- 退出码：正常 `0`；连接失败 `1`；参数错误 `2`（与 CLI 习惯一致即可）。

## 10. TUI 对话面板预留（后续）

对话面板后续需要：

- 会话列表、回合消息、流式输出；
- 发送文本/附件、停止回合、权限应答（如果开放）；
- SSE 事件：`task.updated`、`turn.delta`、`turn.done`、`log.line`、`daemon.status`。

本期只做三件事，避免以后推翻：

1. API 路径版本化，DTO 带 `version`；
2. `TuiDataSource`/HTTP client 抽象出“读”和“订阅”两类方法；
3. 屏幕路由和键盘层独立，后续加屏不用改运维面板页面。

不实现对话面板的接口，不提前造事件总线。

## 11. 分发方案（仅原生 TUI 需要）

### 11.1 平台包

发布 5 个平台包，版本与 `@wemind/tui` 元包精确一致：

```text
@wemind/tui-win32-x64
@wemind/tui-darwin-arm64
@wemind/tui-darwin-x64
@wemind/tui-linux-x64
@wemind/tui-linux-arm64
```

每个包：

```json
{
  "name": "@wemind/tui-win32-x64",
  "version": "1.2.3",
  "os": ["win32"],
  "cpu": ["x64"],
  "files": ["bin/wemind-tui.exe"],
  "license": "MIT"
}
```

二进制放 `bin/`，不加 `bin` 字段（它不是 npm 命令，只由主包解析路径）。`win32-x64` 只覆盖 Windows 64 位 + x64；32 位不在当前范围。Web 的安装位置等 Web 方案再定。

### 11.2 npm 全局安装

TUI 默认不随 `@wemind/cli` 安装，按需装到 npm 全局：

- 发布一个元包 `@wemind/tui`，独立版本；平台包版本跟元包一致；
- 元包用 `optionalDependencies` 引用 5 个平台包，npm 按 `os`/`cpu` 只装当前平台；
- `wemind tui install` 只做一件事：执行 `npm install -g @wemind/tui@latest`，不加 `--prefix`、`--ignore-scripts`、`--force`，不自动 sudo；
- 手工执行同样的 `npm i -g` 也得到完全一样的结果。

全局包由 npm 管理，卸载用 `npm uninstall -g @wemind/tui`。

### 11.3 包布局

```text
@wemind/tui                 元包，无 bin，无脚本
@wemind/tui-win32-x64       bin/wemind-tui.exe
@wemind/tui-darwin-arm64    bin/wemind-tui
@wemind/tui-darwin-x64      bin/wemind-tui
@wemind/tui-linux-x64       bin/wemind-tui
@wemind/tui-linux-arm64     bin/wemind-tui
```

元包：

```json
{
  "name": "@wemind/tui",
  "version": "0.1.0",
  "wemind": { "minCliVersion": "2.4.0" },
  "optionalDependencies": {
    "@wemind/tui-win32-x64": "0.1.0",
    "@wemind/tui-darwin-arm64": "0.1.0",
    "@wemind/tui-darwin-x64": "0.1.0",
    "@wemind/tui-linux-x64": "0.1.0",
    "@wemind/tui-linux-arm64": "0.1.0"
  },
  "license": "MIT"
}
```

平台包不放 `bin` 字段，它不是 npm 命令；由 `@wemind/cli` 的 `wemind tui` 解析路径后启动。

### 11.4 全局解析

`wemind tui` 启动前：

1. `npm root -g` 得到全局 `node_modules`；
2. 找 `<root>/@wemind/tui/package.json`，读 `version` 和 `wemind.minCliVersion`；
3. 平台包可能被 npm 提升到 `<root>/@wemind/tui-<tag>/`，也可能嵌套在元包下，两处都查；
4. 校验平台包版本等于元包版本（TUI 自己的版本，不要求等于 CLI）；
5. 校验 `wemind.minCliVersion <= CLI_VERSION`；只限制下限，不限制上限；
6. 校验二进制存在且可执行；
7. 任一不满足，给明确错误，不启动。

常见错误要分开提示：

- 没装元包 → `wemind tui install`；
- TUI 要求的 CLI 版本高于当前 CLI → `wemind upgrade`；
- TUI 自身版本旧 → `wemind tui --install`；
- 平台包缺失（`--omit=optional`、npm 镜像没同步）→ 重新安装并检查 `npm config get omit`；
- 全局前缀不可写 → 提示配置用户级 prefix，不自动提权。

### 11.5 命令

```text
wemind tui                     # 已装且满足最低 CLI 版本则启动；否则提示安装/升级
wemind tui --install           # 安装最新 TUI 后启动
wemind tui install             # npm i -g @wemind/tui@latest
wemind tui install --from-file .\wemind-tui-2.4.0.tgz
wemind tui status              # 全局元包/平台包版本、路径、可用性
wemind tui uninstall           # npm uninstall -g @wemind/tui
```

`install` 失败直接返回 npm 的错误，不吞掉。

### 11.6 升级

TUI 启动时检查版本，不自动改全局：

`@wemind/tui` 的 `wemind.minCliVersion` 是唯一兼容声明：

- 元包缺失 → 提示 `wemind tui install`；
- `minCliVersion > CLI_VERSION` → 提示先 `wemind upgrade`，不启动 TUI；
- `minCliVersion <= CLI_VERSION` → 允许启动；不检查 TUI 是否“最新”；
- 非 TTY → 直接报错并打印命令，不启动 TUI；
- Windows 上 TUI 正在运行，不能覆盖自身；提示退出后重开。

统一升级走 `wemind upgrade`：

```text
wemind upgrade [--tag latest|beta] [--yes] [--no-restart] [--dry-run]
```

流程：

1. 只允许全局安装；本地/npx 安装直接拒绝并打印手动命令；
2. 预检目标版本：`npm view @wemind/cli@<target>`，如已装 TUI/Web 也检查对应版本；
3. 记录哪些账号的 daemon 正在运行；有运行中任务时提示，非交互必须 `--yes`；
4. 停所有正在运行的 daemon；任一停止失败 → 中止升级，打印手动停止命令；
5. 启动脱离当前 CLI 包的临时 helper（系统临时目录），当前进程退出；
6. helper 执行 `npm install -g @wemind/cli@<target>`，检测到 TUI 已安装则同时装 `@wemind/tui@<target-tui>`（各自 latest，或同一 beta tag）；Web 以后同理；
   - 预检 TUI 的 `minCliVersion` 必须 <= 目标 CLI 版本，否则中止；
7. 校验新版本和平台包；
8. 只重启升级前在运行的账号，不 `start --all`；
9. 写升级日志；失败时尽量用原版本重启，并在日志里说明。

检测到 TUI 进程正在运行 → 直接中止，要求先退出 TUI。

## 12. Web 与桌面壳（后续）

### 12.1 Web

- 时机：TUI 运维面板完成后做 Web 管理界面。
- 复用同一套 `/api/v1`。
- 分发方式等 Web 方案再定；当前只保留 `apps/web` 骨架，未接入 daemon。
- `wemind ui` 读 `ui.json`，打开 `http://127.0.0.1:<port>/?token=…`；Web 资源缺失时先给引导，不返回 404。
- Web 管理界面先按当前账号的单入口做；多账号聚合等 Web 方案再定，不在 TUI 运维面板里提前引入 hub。
- 登录：一次性 token → HttpOnly cookie；Host/Origin 检查；只绑 `127.0.0.1`。
- 页面先做总览/任务/日志/配置，和 TUI 运维面板对齐；不做聊天。

### 12.2 桌面壳

- 只做“客户端 + 生命周期管理”：检查/启动 daemon、托盘、开机自启、打开同一个 Web 页面。
- 不做第二个 daemon，不接管微信连接。
- 等 Web 稳定后再评估 Electron/Tauri；本期不选型。

## 13. 实施阶段与工作量

估算前提：1 人、熟悉代码、含测试和文档；TUI 不含对话面板；Web 管理界面在 TUI 运维面板后单独排。

| 阶段   | 内容                    | 交付                                        | 估算                      |
| ------ | ----------------------- | ------------------------------------------- | ------------------------- |
| 阶段 1 | 数据层 + API 契约       | `ui-api/services`、`/api/v1`、单测          | 3–5 天                    |
| 阶段 2 | TUI 运维面板：只读      | 总览/任务/详情/日志/配置/帮助               | 6–10 天                   |
| 阶段 3 | TUI 运维面板：停止/重试 | 停止/重试、确认框、错误处理                 | 3–5 天                    |
| 阶段 4 | 原生分发                | `@wemind/tui` 元包、5 平台包、全局安装/升级 | 3–5 天                    |
| 阶段 5 | 文档与验收              | 命令参考、功能手册、代码地图、verify        | 2–3 天                    |
| 阶段 6 | Web 管理界面            | 页面、验收                                  | 5–8 天                    |
| 合计   |                         |                                             | TUI 17–28 天 + Web 5–8 天 |

对话面板另估 8–12 天；桌面壳 2–4 周。不要把这些塞进本期。

## 14. 测试与验收

### 14.1 自动化

- **数据层**：临时账号目录，覆盖正常/缺文件/坏 JSON/daemon 未运行；不启动真实 daemon。
- **API**：`node:http` + `fetch` 打真实 server；覆盖 200/400/401/404/500、Host/Origin、token、版本。
- **TUI**：Bubble Tea 的 `Update`/`View` 纯函数测试 + golden 字符串；覆盖空列表、长标题、CJK、窄终端、daemon down。
- **契约**：API DTO 版本、字段缺失兼容；TUI 启动版本检查。
- **打包**：`npm pack` 元包/平台包 → 临时全局 prefix `npm i -g` → `wemind tui status` → 启动；`--from-file` 用 tgz 验证。
- **文档**：`npm run verify`（含 7 项文档守卫）。

### 14.2 手工验收

- Windows Terminal、PowerShell 7、conhost 各跑一次；macOS Terminal/iTerm；Linux xterm/tmux。
- 80×24、120×40、超宽；resize；CJK；`NO_COLOR`。
- daemon 停止/启动/重启；API 端口变化；token 失效；日志轮转。
- TUI 运行中升级：`wemind upgrade` 检测到 TUI 进程应中止并提示退出，不覆盖运行中的 exe。
- 卸载：`wemind tui uninstall` 等价于 `npm uninstall -g @wemind/tui`；主包卸载不影响已单独安装的 TUI，反之亦然。
- Web：`wemind ui` 打开正确端口；资源缺失时显示引导页。

### 14.3 验收标准

- `wemind tui` 在 2 秒内出首屏；1 秒刷新不闪屏。
- daemon 未运行、API 404、token 错误都有可读提示，不崩溃、不丢终端。
- 任务列表与 `wemind task list` 一致；日志 tail 与文件一致。
- 主包安装不因 TUI 安装失败而失败。
- `npm run verify` 全绿。

## 15. 文档与发布影响

新增/修改：

- 本文（设计文档）。
- `docs/README.md`、`llms.txt`：新文档索引。
- `docs/使用指南/命令参考.md`：由 `manage.ts` + `helpText()` 自动生成；补 `CLI_EXAMPLES`、`PARAM_NOTES`。
- `docs/功能手册/功能清单.md` + 对应章节：新增“本地 TUI”功能条目。
- `docs/ai/代码地图.md`：新增 `ui-api/`、`apps/tui/`、`packages/ui-contract/` 入口。
- `docs/repowiki/05-daemon.md`：源码文件数变化。
- `docs/使用指南/08-排障与升级.md`：TUI/Web 安装、升级、卸载。
- Web 静态包 `@wemind/web` 的发布说明、`wemind web install`、`wemind ui`。
- `CHANGELOG.md`：用户可见变更。
- 如果新增环境变量（`WEMIND_UI_PORT`），跑 `npm run docs:tables`。

## 16. 风险

| 风险                        | 影响             | 应对                                                       |
| --------------------------- | ---------------- | ---------------------------------------------------------- |
| 数据层抽取碰 CLI 逻辑       | 现有命令回归     | 数据层阶段只抽只读；CLI 输出格式不动；补对照测试           |
| 本地 API 被本机其他程序访问 | 信息泄露/误操作  | 127.0.0.1 + token + Host/Origin；写操作二次确认            |
| 原生 TUI 分发复杂           | 发布/安装问题    | 全局 npm 安装 + 平台包 CI 矩阵提前验证；`--from-file` 兜底 |
| 全局前缀不可写              | 安装失败         | 提示用户级 prefix，不自动 sudo                             |
| `wemind upgrade` 替换自身   | Windows 文件占用 | 停 daemon、临时 helper、退出旧进程后再 npm i -g            |
| 对话面板范围蔓延            | 本期延期         | 本期只预留 API/路由，不实现聊天                            |
| 终端差异                    | 显示错乱         | CJK/width/resize 测试；最小 80×24；降级颜色                |
| Go 工具链维护               | CI/发布成本      | 固定 Go 版本；TUI 独立 module；平台包发布脚本可重复执行    |

## 17. 已确认方案

已确认（2026-12-03）：

1. TUI 框架：Bubble Tea v2（Go）。
2. 原生分发：npm 全局安装、按需；`@wemind/tui` 独立版本，只声明最低 CLI 版本；平台包版本跟 TUI 元包一致。
3. TUI 运维面板：只读 + 停止/重试（写操作二次确认）。
4. Web：TUI 运维面板后做 Web 管理界面；分发方式等 Web 方案再定。
5. 升级：TUI 启动时检查最低 CLI 版本；`wemind upgrade` 统一升级 CLI/TUI/Web（已安装的才升）；TUI 版本独立。
6. API 端口：默认随机 + `ui.json`；`WEMIND_UI_PORT` 仅用于需要固定时显式覆盖；不做自动 +1，不预留 Web 端口。
7. 控制 MCP 端口：保持现状，默认随机，`WEMIND_CONTROL_PORT` 可选固定；不改成固定端口。
8. TUI 运维面板直连所有已登记账号的 daemon，读各自 `ui.json` 聚合；不引入 hub。
9. `wemind upgrade`：停所有运行中的 daemon，只重启原来在跑的；有运行中任务要确认/`--yes`；停服务失败则中止并提示手动命令；TUI 正在运行则中止；默认 `latest`，`--tag beta` 可选。
