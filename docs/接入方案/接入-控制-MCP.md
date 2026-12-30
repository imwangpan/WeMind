# 接入控制 MCP（本机 Agent 管理 WeMind 任务）

> 最后核对：2026-12-30
>
> 适用：WeMind daemon（`wemind`）正在运行，你想让 brain 之外的 Agent——Claude Desktop、Cursor、OpenCode、自己的脚本——查询任务、看任务详情、给任务补话。派发/恢复/结束任务只对 brain 角色和本地 CLI 开放；`wemind_task_handoff` 还允许外部本地 Agent（worker 不能），用于把电脑上的编码会话一句话转到微信：在本地 Agent 里说「转到手机继续」「转为手机任务」「转为 WeMind 任务」「转为微信任务」等即可触发。
>
> 不适用：让 Agent 直接收发微信。那种场景用 [`@wemind/wechat-mcp`](接入其它-ACP-Agent.md) 的 `wemind-mcp`，它自己长轮询微信，不需要 daemon。两种形态共用同一个 bot token 时**只能二选一**。
>
> 只想查工具怎么用、边界是什么：看[功能手册 10](../功能手册/10-控制-MCP.md)。本文只讲“怎么把它接上”。

## 1. 它是什么

```text
Claude Desktop / Cursor / 外部脚本
        │  HTTP（hub）或固定 stdio（proxy）
        ▼
控制 MCP hub（127.0.0.1:8777，固定入口 + 持久 token）
        │  按 account 参数或默认账号路由
        ▼
对应账号 daemon 内的控制 MCP 端点（127.0.0.1 + Bearer）
        │
        ├─ 任务表（tasks.json）
        ├─ worker 进程池
        └─ 微信发送通道（结果仍推给登录者）
```

- **daemon 是唯一持有微信连接、任务表、worker 池和发送通道的进程**；控制 MCP 是每个账号 daemon 的本地面。
- **hub 是多账号统一入口**：所有账号共用同一地址和 token，工具多一个可选 `account` 参数；省略时走默认账号，传 `key` 或唯一 `label` 路由到对应 daemon。工具列表里还多一个 `wemind_account_list`。
- **brain、worker 的身份固定方式**：ACP 型和 managed 配置副本使用固定 stdio 命令 `wemind control-mcp proxy`，由 daemon 注入 `WEMIND_CONTROL_ROLE` 和 `WEMIND_CONTROL_ACCOUNT`，不依赖默认账号，也不暴露 `account` 参数。direct 配置型 brain/worker 读共享 HTTP 配置，由首轮系统提示要求显式传固定 `role` 和 `account`；HTTP hub 的 `tools/list` 拿不到角色，列表始终是全量工具，权限在调用时判定。
- **角色权限**：只有 `role=brain` 能调用 `wemind_task_dispatch` / `restore` / `stop`；`wemind_task_handoff` 允许 `role=brain` 与外部本地 Agent（不传 `role` 或传 `external`），`worker` 不能调用。`role=brain/worker` 必须同时传 `account`，缺 `account` 报错；不传 `role`（或 `external`）时 `account` 可选，省略走默认账号。
- 外部客户端可以不传 `account`（走默认账号），也可以在每次调用时指定（如 `account: "主号"`）；`account` 仍可选，但工具权限与 worker 一样受限。
- 它**不**轮询微信、不持有 bot token、不暴露 `get_messages` / `send_text_message`，所以不会和 daemon 抢消息。

## 2. 前提

1. daemon 已启动：`wemind start`（或 `wemind login --start`）；`wemind start` 会同时确保 hub 在运行。
2. 控制端点和 hub 默认开启；如果设过 `WEMIND_CONTROL_MCP=0`，不会自动启动 hub，`hub start` 也会拒绝（已运行的 hub 仍会被 `hub stop` 停止）。
3. **账号相关工具**操作的是某个账号 daemon 的 `owner`；通过 `account` 参数选择账号，不能跨账号。账号无关工具在 hub 进程里本地执行，不需要任何 daemon 在运行。

hub 是独立于账号 daemon 的本机服务，状态和日志在数据根目录：

```text
<数据根>/control-hub.json   # 全局 hub 运行时（url/port/pid/version/startedAt）
<数据根>/control-hub.token  # 持久 Bearer token；POSIX 0600，首次生成后重启/升级不变
<数据根>/control-hub.port   # 上次实际监听端口，hub 停止后 status 仍能据此比对
<数据根>/logs/control-hub.log
```

hub 默认监听 `http://127.0.0.1:8777/mcp`，端口可用 `WEMIND_CONTROL_HUB_PORT` 修改（改后需要重启 hub，并更新外部配置）。端口被占时启动失败并写明原因，不会自动换端口。

每个账号 daemon 仍只在自己的账号目录写：

```text
<账号目录>/control-mcp.json   # {protocol,pid,url,token,auth,version,startedAt}
```

轮询时按选中的账号读取对应 daemon 的 runtime；daemon 重启后下一次调用自动重连。

### 2.1 直接打印配置与管理 hub

```bash
wemind control-mcp hub status            # 查看 hub 是否运行（不打印 token）
wemind control-mcp hub start|stop|restart
wemind control-mcp print-config          # 输出 hub 固定地址（外部客户端入口）
wemind control-mcp print-config --stdio  # 输出固定 stdio proxy 配置
wemind control-mcp proxy                 # 固定 stdio proxy，供所有客户端共用
wemind control-mcp instructions          # 打印给 Agent 看的说明
wemind control-mcp install --agent pi    # 给配置型 Agent 写固定 hub HTTP 配置
wemind control-mcp status --agent pi     # 查看是否已安装；entry 不匹配时标记「已安装但已过期」
wemind control-mcp remove --agent pi     # 卸载
```

`print-config` 输出可以直接贴进支持 `mcpServers` 的客户端配置。HTTP 输出指向固定 hub；hub 未运行时会先启动它。Cline/OpenCode 的 HTTP 条目 `type` 不是 `http`，手动配置时用 `print-config --http --agent <名字>` 按该 Agent 的 `mcpHttpType` 生成。`WEMIND_CONTROL_AUTH=0` 只影响账号 daemon，hub 始终要求 Bearer token。旧版 `--key` / `--source` 参数已删除，传入会直接报错并提示重新 `wemind control-mcp install --agent <名字>`。

## 3. 接法一：固定 stdio（proxy）

适合 Claude Desktop、Cursor 等“客户端拉起子进程”的 MCP 配置。先安装 CLI（`npm i -g @wemind/cli`），确保 `wemind` 在 PATH 上；然后让 `wemind control-mcp print-config --stdio` 打印配置。

`proxy` 没有参数，所有客户端共用同一条命令：工具列表包含所有账号相关工具（多一个可选 `account` 参数）和 `wemind_account_list`；它**不需要 hub 进程在运行**，每次调用按 `account` 直接连接目标账号 daemon（省略走默认账号）。

```json
{
  "mcpServers": {
    "wemind_control": {
      "command": "node",
      "args": ["<wemind 安装目录>/dist/cli.js", "control-mcp", "proxy"]
    }
  }
}
```

也可以直接写 `command: "wemind", args: ["control-mcp", "proxy"]`。Windows 上让客户端启动 `node.exe` + JS 文件，不要直接启动 `.cmd` / `.bat`；`print-config --stdio` 会优先打印 `process.execPath` + 当前 CLI 的 JS 入口。

brain / worker 在 ACP 会话或 managed 配置副本里也走同一条固定命令，由 daemon 注入 `WEMIND_CONTROL_ROLE`（`brain` 或 `worker`）和 `WEMIND_CONTROL_ACCOUNT`（固定账号 key）；此时工具列表按角色过滤，不出现 `account` 参数，也不会暴露 `wemind_account_list`，缺少账号会直接报错。direct 配置型 brain/worker 使用共享 HTTP 配置时，由 WeMind 首轮系统提示要求每次显式传 `role` 和固定 `account`：`role=brain` 才能用派发/恢复/结束，`role=worker` 与外部客户端同为受限权限（但外部本地 Agent 可调用 handoff）；`role=brain/worker` 缺 `account` 会报错（`tools/list` 仍是全量列表，含 `account`/`role` 与 `wemind_account_list`）。只有错误明确表示 role/account 是不被接受的参数时，才在该次调用去掉它们重试；权限或业务错误不要去掉。

proxy 启动时**不连接** daemon：MCP 客户端可以先起、daemon 后起；首次 `tools/list` / `tools/call` 才会连接并在失败时返回可操作错误。

proxy 的环境变量：

| 变量                     | 说明                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `WEMIND_CONTROL_ROLE`    | ACP / managed 配置型由 WeMind 注入 `brain` / `worker`；外部客户端不设置，按外部角色处理；direct 配置型改由首轮提示显式传 `role` |
| `WEMIND_CONTROL_ACCOUNT` | 仅 WeMind 内部注入：固定账号 key；brain/worker 必填，外部客户端不设置                                                           |
| `WEMIND_HOME`            | WeMind 数据根目录；自定义账号根目录时随配置传给 proxy                                                                           |

### 3.1 brain 自动注入（默认开启）

brain 是 daemon 启动的 ACP Agent。daemon 在建立 ACP 会话时，会通过 `activeMcpServers()` 自动把 `wemind_control` 这个 stdio proxy 条目加进 `session/new`（以及 `session/load` / `session/resume`）的 `mcpServers`：

- `direct`：ACP 型只影响本次 ACP 会话，不写 Agent 的真实配置文件；config 型走下面的 `install`；
- `managed`：ACP 型直接下发；`mcpDelivery: "config"` 的 Agent（pi / Copilot）由 `ensureBrainHome()` → `applyBrainCopy()` 把固定 stdio 条目写进账号副本的 MCP 配置，并注入 `WEMIND_CONTROL_ROLE=brain` 和 `WEMIND_CONTROL_ACCOUNT=<账号>`，不随默认账号变化；关闭 `WEMIND_CONTROL_BRAIN=0` / `WEMIND_CONTROL_MCP=0` 时删除旧条目；
- 关闭：`WEMIND_CONTROL_BRAIN=0`（只关 brain 注入，外部 MCP 不受影响）；
- 旧会话：如果当前会话已经建立、加载时没有这个条目，发一次「新会话」即可。

brain 回合内调用 `wemind_task_dispatch` 会先进入 **10 秒 `pending`**，工具返回 `MUST_SEND_VERBATIM` 标记下方那段；brain 把它作为最终回复发出后 daemon 才开始计时，用户回「拒绝」就取消任务并让 brain 在当前对话继续；不回则自动开始。`wechat-settings.json` 的 `delegation: "off"` 只关 brain 自动派发，外部 MCP 仍可正常派发。

如果不想用 ACP 自动注入，仍可手动配置：用 `wemind control-mcp print-config --stdio` 生成条目，按 Agent 的 MCP 配置方式加进去，重开会话后让它先调 `wemind_help`。不要把 `wemind-mcp` 配给 brain。那是另一个微信 poller。

**worker 的自动注入**：daemon 给 ACP worker 建会话时下发固定命令 `wemind control-mcp proxy`，并注入 `WEMIND_CONTROL_ROLE=worker`、`WEMIND_CONTROL_ACCOUNT=<账号>`：worker 只看到列任务、看详情、补话、暂存附件等任务工具，`wemind_task_dispatch` / `wemind_task_stop` / `wemind_task_restore` / `wemind_task_handoff` 不注册，也不暴露 `wemind_account_list`。`managed` 的配置文件型 worker 会在副本里拿到同样的固定条目和环境变量；`WEMIND_CONTROL_WORKER=0` / `WEMIND_CONTROL_MCP=0` 可关闭。worker 之间不直连，所有消息仍由 daemon 排队、投递和审计。

worker 的 ACP 会话控制条目会把当前任务编号放进这次 MCP 进程的 `WEMIND_TASK_ID`；连接复用时不把编号放进 worker 主进程 env。配置文件型 worker 的 MCP 进程可能复用，因此 `wemind_task_inject` 需要显式 `from_task_id`，CLI 对应 `--from <编号>`。不传会返回 `worker_identity_required`；给自己发消息返回 `self_message_forbidden`。

### 3.2 配置型 Agent（direct 下写一次）

`pi`、Copilot 这类 Agent 不读 ACP `session/new.mcpServers`，只在启动时读自己的 MCP 配置文件。`managed` 下不用管；`direct` 下执行一次：

```bash
wemind control-mcp install --agent pi                     # 写入 hub 固定入口（多账号，省略 account 走默认账号）
wemind control-mcp status --agent pi
wemind control-mcp remove --agent pi
```

- 写入前生成 `<配置文件>.wemind-backup-<时间戳>`；由 `McpAdapter` 严格读取 + 原子写，保留其它 MCP 和配置键；文件语法坏了直接报错，不覆盖。
- 条目形状为 `{ type: "<Agent 的 mcpHttpType，缺省 http>", url: "http://127.0.0.1:8777/mcp", headers: { Authorization: "Bearer <hub token>" } }`（Cline 用 `streamableHttp`、OpenCode 用 `remote`，`install --agent` / `print-config --http --agent` 会按 Agent 类型生成），安装前会确保 hub 在运行。
- 外部客户端固定 HTTP 配置不依赖 `WECHAT_DATA_DIR` 等账号环境变量，token 已写进 headers；旧版带 `--key` / `--source` 的配置不再兼容，`status` 会标记「已安装但已过期」，跑一次 `install --agent <名>` 更新为固定 HTTP 配置。`WECHAT_DATA_DIR` 只对内部 brain/worker 的托管 stdio 条目生效（支持前台直跑和自定义数据目录）；外部 stdio 和 HTTP hub 都按账号注册表/默认账号路由，忽略它。
- 配置型 Agent 只在启动/新会话时读配置；写完要重启该 Agent（或发「新会话」）。
- 只支持 `mcpDelivery: "config"` 的 Agent；`acp` 型请直接用自动注入，`managed` 会自动写副本，不需要 install。

这条路径刻意不自动执行：`direct` 模式下 daemon 不偷偷改 Agent 的真实配置，把写入时机交给用户。

## 4. 接法二：HTTP 直连（hub）

支持 Streamable HTTP 的客户端可以直接连 hub：

```json
{
  "mcpServers": {
    "wemind_control": {
      "type": "http",
      "url": "http://127.0.0.1:8777/mcp",
      "headers": {
        "Authorization": "Bearer <control-hub.token 里的 token>"
      }
    }
  }
}
```

- hub 只绑 `127.0.0.1`，不要改写成 `0.0.0.0`；token 首次生成后持久保存在 `control-hub.token`，重启不变，删掉 token 文件会重新生成（旧配置随后 401，需要重跑 `print-config` / `install`）。
- 调用账号相关工具时传入 `account`（key 或唯一 label）；不传时使用默认账号；传了不存在的账号报错并列出可用账号，不回退到其它账号。外部客户端与 worker 权限相同：仅传 `account`、不传 `role`（或传 `role=external`）时不能调用派发/恢复/结束，但外部本地 Agent 可以调用 `wemind_task_handoff`；`worker` 不能调用这四个工具；`role=brain/worker` 必须同时传 `account`。
- `/health`（GET/HEAD）不需要 token，返回 `{ok,role:"hub",protocol,version,pid}`，可用于探活。
- 远程访问当前**不做**；以后要远程再上 gateway/TLS，不要直接把端口暴露到公网。

## 5. 工具

外部客户端（固定 stdio proxy 或 HTTP hub）下，所有账号相关工具都多一个可选参数 `account`（key 或唯一 label）和可选 `role`（省略或 `external` 均按外部处理）；不传 `account` 走默认账号。外部客户端不能调用派发/恢复/结束，但可以调用 `wemind_task_handoff` 把本地 Agent 会话交给 WeMind。账号无关工具（`wemind_help`、`wemind_agent_guide`、`wemind_agent_spec`、`wemind_agent_list`、`wemind_agent_check`）在 hub 进程本地执行，`account` 会被忽略。WeMind 内部的 brain / worker 由 `WEMIND_CONTROL_ROLE` + `WEMIND_CONTROL_ACCOUNT`（ACP / managed）或首轮提示显式传 `role` + `account`（direct 配置型）固定角色和账号：`role=brain/worker` 缺 `account` 会报错；ACP / managed 的固定 stdio 身份下工具参数里没有 `account`，不暴露 `wemind_account_list` 和该角色不可用的工具；direct 配置型走共享 HTTP hub 时 `tools/list` 始终是全量工具列表（含 `account`/`role` 与 `wemind_account_list`），权限在调用时判定：只有 `brain` 能调用派发/恢复/结束，`wemind_task_handoff` 允许 `brain` 与外部本地 Agent，`worker` 不能调用。

| 工具                   | 参数                                                                   | 返回 / 行为                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wemind_help`          | 无                                                                     | 返回本页的使用说明（前提、接法、工具、委派流程）                                                                                                                                                                                                                                                                                                                                                                                                          |
| `wemind_account_list`  | 无                                                                     | 列出已登记账号：`key`、`label`、是否为默认、daemon 是否在运行（`{default,accounts}`）                                                                                                                                                                                                                                                                                                                                                                     |
| `wemind_whoami`        | 无                                                                     | 返回当前控制 MCP 的 `from_task_id`、`can_dispatch`、`owner`、`source`                                                                                                                                                                                                                                                                                                                                                                                     |
| `wemind_daemon_status` | 无                                                                     | daemon 版本、pid、登录者、数据目录、任务计数                                                                                                                                                                                                                                                                                                                                                                                                              |
| `wemind_task_list`     | 无                                                                     | 文本任务表 + JSON；含编号、agent、状态、轮次、cwd、最近结果                                                                                                                                                                                                                                                                                                                                                                                               |
| `wemind_task_status`   | `task_id`                                                              | 单条任务详情                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `wemind_task_dispatch` | `instruction`，可选 `context` / `agent` / `cwd`                        | 仅 brain 可用；返回 `task_id` 和 `MUST_SEND_VERBATIM` 标记下方那段，brain 回合内先进入 10 秒 `pending`；结果仍推给微信登录者                                                                                                                                                                                                                                                                                                                              |
| `wemind_task_inject`   | `task_id` + `text`，可选 `expects_reply` / `from_task_id`              | 给任务补话：等你回复 → 立即交付；运行中 → 排队进下一轮；已中断 → 续跑；worker 必须带自己的任务身份                                                                                                                                                                                                                                                                                                                                                        |
| `wemind_task_restore`  | 可选 `task_id` / `query` / `requestId`                                 | 仅 brain 可用；恢复已结束任务；只给 `query` 或不给参数只列候选                                                                                                                                                                                                                                                                                                                                                                                            |
| `wemind_task_stop`     | 可选 `task_id`（数字或 `"all"`）                                       | 仅 brain 可用；结束一条/全部；正在跑的任务会被杀，等回复的任务保留给池复用                                                                                                                                                                                                                                                                                                                                                                                |
| `wemind_task_handoff`  | 可选 `session_id` / `agent` / `cwd` / `summary` / `requestId`          | brain 与外部本地 Agent 可用（worker 不可用）；用户说「转到手机继续 / 转为手机任务 / 转为 WeMind 任务 / 转为微信任务」等时由本地 Agent 调用；把会话交给 WeMind，接回为「等你回复」任务（不自动运行）；省略 `session_id` 时按 `agent`+`cwd` 自动查找最近本地会话（pi/claude-code/codex/opencode）；同会话正在运行/待开始时拒绝，已有「等你回复」「待电脑继续」或「待继续」任务则复用编号（「等你回复」原地更新）；工具只移交会话记录，不关闭本地 Agent 进程 |
| `wemind_attach_file`   | `source`，可选 `kind`（`auto`/`image`/`file`/`video`）/ `from_task_id` | 把本地/相对路径/`file://`/http(s) 文件、图片或视频暂存到当前回合，随最终回复统一发出；仅暂存，停止/异常时丢弃                                                                                                                                                                                                                                                                                                                                             |
| `wemind_agent_guide`   | 可选 `format`（`text`/`json`）                                         | 返回本机接入指南（同 `agent guide`，含本机命令前缀与给 Agent 的一句话模板）                                                                                                                                                                                                                                                                                                                                                                               |
| `wemind_agent_spec`    | 可选 `format`（`markdown`/`json`）                                     | 返回自定义 Agent 定义的字段表（`agent spec` 的 MCP 版；`json` 含 JSON Schema）                                                                                                                                                                                                                                                                                                                                                                            |
| `wemind_agent_list`    | 无                                                                     | 列出本机 Agent 定义：来源（内置/本机/包）、可用性、最近一条探测记录                                                                                                                                                                                                                                                                                                                                                                                       |
| `wemind_agent_check`   | `target`（已安装的定义名，或 `.json` 文件路径）                        | 只做 schema 校验与定义摘要，**不 spawn 进程**（避免 MCP 调用卡住）                                                                                                                                                                                                                                                                                                                                                                                        |

四个 `wemind_agent_*` 工具是只读的：写盘与换脑仍走 CLI（`agent add` / `brain switch`），MCP 不提供。

`wemind_attach_file` 是当前唯一的出站媒体入口：最终回复里的 Markdown 图片 / 附件链接不再解析。`source` 支持本地绝对/相对路径（相对当前回合 cwd）、`file://`、`http(s)` URL；单回合最多 20 个，同来源去重。`external` 会话拒绝；brain 绑定 `brain:<owner>` 活跃回合；worker 用会话任务号或 `from_task_id` 绑定（配置型 worker 必填），必须属于当前 owner。敏感文件返回 `SENSITIVE_FILE` 并记入待补发；成功只表示“已接收，将随最终回复发出”，不是已发送。

控制 MCP 的进程角色主要由 daemon 注入的 `WEMIND_CONTROL_ROLE=brain|worker` 决定，外部客户端不设置该变量；配置型 direct 的 brain/worker 则在共享 HTTP 工具调用里显式传 `role` 和固定 `account`，由首轮系统提示引导。`role=brain/worker` 必须同时传 `account`；不传 `role`（或 `external`）时按外部客户端处理：不能派发/恢复/结束，但可调用 `wemind_task_handoff`；`account` 可选。`WEMIND_CONTROL_ACCOUNT` 对 ACP / managed 配置型的 brain/worker 必填。stdio proxy 只在角色是 `brain`/`worker` 时读取账号环境变量、只在 `worker` 时读取 `WEMIND_TASK_ID`，避免外部子进程继承残留身份。

`wemind_task_handoff` 显式传 `session_id` 时必须非空、符合白名单；省略时需同时传 `agent` 和 `cwd`，由服务端查找最近的本地会话。同一个 `sessionId` 同一时间只能有一个写者（电脑端与 WeMind 不能同时写），交回电脑用微信指令「电脑继续 <编号>」。

调用成功后本地 Agent 应立刻停手、结束本轮回复，并提醒用户关闭当前本地会话（或至少不要再在这个窗口发消息）；工具不会关闭本地 Agent 进程，也不要让 Agent 尝试杀掉自己，避免回复发不出去。

`instruction` 上限 4000 字，给已有任务补话的 `text` 上限 16000 字。worker **看不到当前对话**，所以指令要自包含：目标、输入、输出位置、验收标准；需要少量聊天背景时用 `context`（同样上限 4000 字），不要整段粘贴聊天记录。`cwd` 必须是已存在的绝对目录；UNC/网络路径会被拒绝。

任务工具同时返回 `content`（中文文本）和 `structuredContent`（`{schemaVersion:1, ok, data|error}`）；当前 MCP SDK 没有 `outputSchema`，以 `structuredContent` 为准。worker 的协作消息返回的是投递回执（`immediate` / `queued` / `resumed`），不是目标任务的结果；要结果就让对方 `task-reply`，或稍后查 `wemind_task_status` / CLI `task-show`。

brain 回合内的派发默认进入 10 秒 `pending`：工具返回 `MUST_SEND_VERBATIM` 标记下方那段，brain 作为最终回复发出后 daemon 才开始计时；用户回「拒绝」会取消并让 brain 在当前对话继续，不回则自动开始。`wechat-settings.json` 的 `delegation: "off"` 只关 brain 自动派发；外部客户端和 worker 本来就不能派发，本地 CLI 派发不受影响。

示例（外部 Agent 侧调用意图）：

```text
先调 wemind_task_list 看有没有在跑的任务；
给已有任务补话：wemind_task_inject，task_id = 3，text = "用方案 B"；
需要新派任务或结束任务时，由用户在大脑回合或本地 CLI `wemind task` / `wemind task-stop` 完成。
```

## 6. 安全边界（本地同用户，从简但不裸奔）

- 只监听 `127.0.0.1`；账号 daemon 的 Bearer token 每次启动随机生成，写在 `control-mcp.json`（POSIX 0600；Windows 依赖用户目录 ACL）；hub 的 token 首次生成后持久保存在 `control-hub.token`，上次端口记在 `control-hub.port`；端口和地址固定。
- 本机同用户、只想省掉 token 时，给 **daemon** 设 `WEMIND_CONTROL_AUTH=0`（`false`/`off`/`no` 等价）：关闭账号端点 Bearer，只保留 Host/Origin 校验。hub 始终要求 Bearer，不受它影响。
- 校验 Host 为 `127.0.0.1` / `localhost` / `[::1]`，Origin 为本地或 `null`；请求体上限 4 MiB。
- 工具只接收纯数据：没有 `user` / `bin` / `args` / `shell` 参数；操作对象永远是 daemon 的 `owner`。
- 不暴露微信收发工具，避免第二个 poller / 回环。
- 本机同用户的其它进程本来就能读账号目录；token 主要防误连和跨机访问，不是强隔离。
- **角色权限不是强隔离**：`WEMIND_CONTROL_ROLE` 只约束 WeMind 注入的 stdio proxy；配置型 direct 的 brain/worker 身份依赖模型按提示传 `role`/`account`，不传时 hub 按外部客户端处理（不能派发/恢复/停止，但可调用 `wemind_task_handoff`；拿不到 brain 的派发/停止权限）；但任何调用方都可以自报 `role=brain`，所以它不是安全边界。需要强隔离时用独立 OS 用户、容器或任务级 token。

## 7. 故障排查

| 现象                                                     | 处理                                                                                                                                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wemind control-mcp proxy` 提示找不到 `control-mcp.json` | 确认目标账号已 `wemind start`；检查 `account` 参数或内部注入的 `WEMIND_CONTROL_ACCOUNT` 是否正确；确认 `WEMIND_CONTROL_MCP` 不是 `0`                                                                          |
| 旧配置报 `旧版 --key/--source 不再支持`                  | 重新执行 `wemind control-mcp install --agent <名字>`，或按固定 HTTP / stdio 配置更新                                                                                                                          |
| hub 401 / 连接被拒绝                                     | 看 `wemind control-mcp hub status`；没运行就 `wemind control-mcp hub start`；token 变了重新 `print-config` 或 `install`                                                                                       |
| hub 端口被占                                             | 停止占用 8777 的程序，或设 `WEMIND_CONTROL_HUB_PORT` 换端口后重启并更新客户端配置                                                                                                                             |
| 工具报“默认账号的 daemon 没在运行”                       | 按提示执行 `wemind start <key>`，或用 `account` 指定其它账号                                                                                                                                                  |
| 工具报“找不到账号 / label 对应多个账号”                  | 用 `wemind_account_list` 查看可用账号；label 重名时传 key                                                                                                                                                     |
| 工具返回“没有 #N 号任务”                                 | 编号属于所选账号；任务已结束或换了账号                                                                                                                                                                        |
| 工具列表为空 / 握手失败                                  | 先用 `wemind_account_list` 或 `wemind_daemon_status` 探活；确认 bridge/HTTP 指向正确的 hub 或账号                                                                                                             |
| 工具报“仅 brain 角色可用”                                | 外部客户端与 worker 不能派发/恢复/结束；`wemind_task_handoff` 仅允许 brain 和外部本地 Agent（worker 会被拒）；由 brain/外部本地 Agent 或本地 CLI 操作；配置型 direct brain 需传 `role=brain` 和固定 `account` |

## 8. 与 `wemind-mcp` 的区别

|             | `wemind-mcp`（`@wemind/wechat-mcp`） | `wemind control-mcp proxy`（随 `@wemind/cli`） |
| ----------- | ------------------------------------ | ---------------------------------------------- |
| 谁连微信    | 它自己长轮询                         | daemon                                         |
| 需要 daemon | 不需要（且不能同时跑）               | 必须                                           |
| 主要能力    | 收消息 / 发消息 / 媒体               | 查任务 / 派任务 / 回复任务 / 结束任务          |
| 谁生成回复  | 客户端 Agent                         | daemon 的 brain 或 worker                      |
| 典型客户端  | 任意 MCP 客户端                      | brain、Claude Desktop、Cursor、本机脚本        |

控制 MCP 是 daemon 的“管理插座”，不是第三种接微信形态。
