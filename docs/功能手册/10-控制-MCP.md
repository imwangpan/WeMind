# 10 控制 MCP

> 最后核对：2026-12-30

**一句话**：让本机别的 AI（或大脑自己）通过 MCP 接口，管这台机器上正在跑的 WeMind 任务；还可以把要发到微信的文件/图片/视频暂存到当前回合，或把电脑上的本地 Agent 会话交给 WeMind 接着做。

**不是什么**：它不**直接收发**微信消息；那是 `@wemind/wechat-mcp` 的活。`wemind_attach_file` 只暂存媒体，由 daemon 随当前回合最终回复统一发出。两个包别装混。

## 10.1 它能干什么

| 能                                 | 不能                      |
| ---------------------------------- | ------------------------- |
| 查 daemon 在不在、有多少任务       | 收发微信消息              |
| 列任务、看某条任务详情             | 改账号、改配置            |
| 派一条后台任务                     | 起第二个微信机器人        |
| 给任务补话（等回复/运行中）        | 直接操作文件系统          |
| 停一条或全部任务                   |                           |
| 让 worker 查看任务并给别的任务补话 | worker 派新任务或结束任务 |
| 暂存要回传到微信的图片/文件/视频   | 直接发微信消息            |

**依据**：`packages/wechat-daemon/src/control-mcp/hub/manager.ts`、`packages/wechat-daemon/src/control-mcp/hub/router.ts`。

**边界**：

- 只管理**所选账号**的任务；省略 `account` 时走默认账号。
- 账号相关工具需要该账号 daemon 在跑；全局 hub 进程本身不连 daemon，daemon 没跑时调用会报可操作的错误。
- 本机服务，只听 `127.0.0.1`；多账号共用一个固定 hub 入口（默认 `http://127.0.0.1:8777/mcp`）。
- 接入方式：所有客户端共用固定配置——支持 HTTP 的连全局 **hub**（`http://127.0.0.1:8777/mcp`），只支持命令行的用固定 stdio 命令 `wemind control-mcp proxy`。外部客户端在工具参数里用 `account` 选账号；brain / worker 由 WeMind 注入固定角色和账号，不能切换。旧版带 `--key` / `--source` 的配置不再兼容。
- 权限：只有 `brain` 能调用派发/恢复/结束任务；`wemind_task_handoff` 允许 `brain` 和外部本地 Agent（`role` 省略或传 `external`）调用，`worker` 不能用；外部客户端和 worker 其余权限是查询、补话等受限工具。

## 10.2 怎么让本机 Agent 连上

**一句话**：三种接法，按客户端能力选一种；所有客户端共用同一份固定配置，重启、停启、升级都不变，不再按账号各写一份。

全局 hub 由 `wemind start` / `restart` 自动拉起（`wemind control-mcp hub status|start|stop|restart` 可手动管理），端口默认 `8777`，可用 `WEMIND_CONTROL_HUB_PORT` 改；状态文件是 `<WEMIND_ROOT>/control-hub.json`，日志在 `<WEMIND_ROOT>/logs/control-hub.log`。token 单独持久保存在 `<WEMIND_ROOT>/control-hub.token`（权限 0600，首次生成后重启或升级不变）；实际监听端口记在 `<WEMIND_ROOT>/control-hub.port`，hub 停止后 `status` 仍能按它比对已安装配置。

### 接法一：HTTP 直连 hub（适合支持 HTTP MCP 的客户端）

```
wemind control-mcp print-config --http
```

输出一段 JSON：`http://127.0.0.1:8777/mcp` + `Authorization: Bearer <token>`。hub 没在运行时 print-config 会先临时探测，仍不可用则报错并提示启动。Cline / OpenCode 的 `type` 不同，手动配置用 `print-config --http --agent <名字>` 按该 Agent 的 `mcpHttpType` 输出。

### 接法二：stdio 代理（适合只支持命令行启动的客户端）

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

```
wemind control-mcp print-config --stdio     # 直接打印这段配置
```

`proxy` 没有参数，所有客户端共用这一条命令：工具列表包含 `account` 可选参数和 `wemind_account_list`，每次调用按 `account` 连接目标账号 daemon（省略走默认账号），不需要 hub 进程在运行，也不写死 token。WeMind 内部的 brain / worker 在 ACP 会话或 managed 配置副本里也走这条命令，由 daemon 注入 `WEMIND_CONTROL_ROLE` 和 `WEMIND_CONTROL_ACCOUNT`，只看到当前角色可用工具、只路由到固定账号，不暴露 `account` 参数。默认 `direct` 模式下，使用共享 HTTP 配置的 brain / worker 由 WeMind 在首轮系统提示里要求模型每次调用显式传固定 `role` 和 `account`；HTTP hub 在 `tools/list` 阶段拿不到角色，列表仍是全量工具（含 `account`/`role` 与 `wemind_account_list`），权限在调用时判定：`role=brain/worker` 必须同时传 `account`（缺则报错），只有 `brain` 能调用派发/恢复/结束；`wemind_task_handoff` 允许 `brain` 和外部本地 Agent，`worker` 被拒；不传 `role` 或传 `external` 时 `account` 可选（默认账号）。旧配置里的 `--key` / `--source` 会直接报错并提示重新 `wemind control-mcp install --agent <名字>`。

### 接法三：写进 Agent 自己的配置文件

```
wemind control-mcp install --agent pi        # 写固定 hub HTTP 配置（多账号，省略 account 走默认账号）
wemind control-mcp status --agent pi         # 看装没装（已过期会提示重新 install）
wemind control-mcp remove --agent pi         # 卸载
```

**边界**：

- `install` 只对 `mcpDelivery: "config"` 的 Agent 有意义（如 pi、copilot）；`acp` 型不需要写配置。
- `managed` 模式会自动给 brain / worker 副本写固定 stdio 条目，并注入该账号的角色和账号环境变量，不用手动 `install`，也不受默认账号变化影响。
- `direct` 模式下 WeMind **不会**偷偷改真实配置，必须显式执行上面这条。
- 写的是固定 hub HTTP 配置，需要 hub 在运行（`install` 会先确认）；旧版带 `--key` / `--source` 的配置不再兼容，需重新 `install` 或按固定命令更新。
- `--dry-run` 可以先看会写什么，不动文件；配置文件语法坏了直接报错不覆盖，写入前会生成备份。

**依据**：`packages/wechat-daemon/src/cli/subcommands/cli-control-mcp.ts:USAGE`、`packages/wechat-daemon/src/control-mcp/config-install.ts`、`packages/wechat-daemon/src/control-mcp/hub/manager.ts`。

**worker 的自动注入**：daemon 给 ACP worker 建会话时会下发固定命令 `wemind control-mcp proxy`，并注入 `WEMIND_CONTROL_ROLE=worker`、`WEMIND_CONTROL_ACCOUNT=<当前账号>`；配置文件型 worker 在 `managed` 副本里也会拿到同样的固定条目和环境变量。direct 下的配置型 worker 读共享 HTTP 配置时，WeMind 在首轮系统提示里要求每次显式传 `role=worker` 和固定 `account`（只有明确报 role/account 参数不被接受时才在该次调用去掉重试）；`tools/list` 仍是全量列表，但调用 dispatch/restore/stop/handoff 都会被 hub 拒绝。ACP / managed 的固定 stdio 条目按角色过滤工具列表，worker 只看得到 `wemind_help`、`wemind_daemon_status`、`wemind_whoami`、`wemind_task_list`、`wemind_task_status`、`wemind_task_inject`、`wemind_attach_file`，派发/恢复/移交/结束工具不会出现在工具列表里。`WEMIND_CONTROL_WORKER=0` 或 `WEMIND_CONTROL_MCP=0` 可以关掉这条注入，关闭后 worker 仍可用 JSON CLI 给已有任务发消息（但无法回传媒体）。

## 10.3 工具（按角色）

外部客户端（HTTP hub 或固定 stdio proxy）下，所有**账号相关工具**额外带可选参数 `account`（账号 key 或唯一 label）；不传走默认账号，传了不存在的账号会报错并列出可用账号，不会回退到其它账号；外部客户端还可以传 `role`（省略或 `external` 均按外部处理）；外部客户端不能派发/恢复/结束，但可以用 `wemind_task_handoff` 把本地 Agent 会话交给 WeMind。WeMind 内部的 brain / worker 由环境变量（ACP / managed）或首轮提示要求显式传固定 `role` 与 `account`（配置型 direct）固定身份；`role=brain/worker` 缺 `account` 会报错。ACP / managed 的固定 stdio 身份下工具参数里没有 `account`，也不会暴露 `wemind_account_list` 或该角色不可用的工具（如 worker 的派活、恢复、移交、结束）。配置型 direct 走共享 HTTP hub 时 `tools/list` 始终是全量工具列表（含 `account`/`role` 与 `wemind_account_list`），权限在调用时判定：只有 `brain` 能调用派发/恢复/结束，`worker` 与外部客户端都会被拒；`wemind_task_handoff` 允许 `brain` 与外部本地 Agent，`worker` 被拒。账号无关工具（`wemind_help`、`wemind_agent_guide`、`wemind_agent_spec`、`wemind_agent_list`、`wemind_agent_check`）在 hub 进程本地执行，忽略 `account`。

| 工具                   | 参数                                                                  | 干什么                                                                                                                                           | worker 可用                                        |
| ---------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| `wemind_help`          | 无                                                                    | 打印使用说明（和 `wemind control-mcp instructions` 同一份）                                                                                      | 是                                                 |
| `wemind_account_list`  | 无                                                                    | 列出已登记账号：key、label、是否默认、daemon 是否在运行（ACP/managed 固定身份不暴露；HTTP hub 共享配置下可见）                                   | 否（ACP/managed 隐藏；HTTP hub 可见）              |
| `wemind_daemon_status` | 无                                                                    | 版本、pid、登录者、数据目录、各状态任务数                                                                                                        | 是                                                 |
| `wemind_whoami`        | 无                                                                    | 当前会话身份：`from_task_id`、`can_dispatch`、owner、source                                                                                      | 是                                                 |
| `wemind_task_list`     | 无                                                                    | 列出任务（表格 + JSON）                                                                                                                          | 是                                                 |
| `wemind_task_status`   | `task_id`                                                             | 看一条任务的详情                                                                                                                                 | 是                                                 |
| `wemind_task_dispatch` | `instruction`、`context?`、`agent?`、`cwd?`                           | 派一条后台任务，返回 `#N`（仅 brain 可用）                                                                                                       | 否（ACP/managed 隐藏；HTTP hub/外部调用时拒绝）    |
| `wemind_task_inject`   | `task_id`、`text`（上限 16000 字）、`expects_reply?`、`from_task_id?` | 给任务补话：等你回复→立即交付；运行中→排队进下一轮                                                                                               | 是                                                 |
| `wemind_task_stop`     | `task_id` 或 `"all"`                                                  | 停一条或全部（仅 brain 可用）                                                                                                                    | 否（ACP/managed 隐藏；HTTP hub/外部调用时拒绝）    |
| `wemind_task_restore`  | `task_id?`、`query?`                                                  | 恢复已结束任务；只给 `query` 或不给参数只列候选（仅 brain 可用）                                                                                 | 否（ACP/managed 隐藏；HTTP hub/外部调用时拒绝）    |
| `wemind_task_handoff`  | `session_id?`、`agent?`、`cwd?`、`summary?`、`requestId?`             | 把电脑上的本地 Agent 会话交给 WeMind，接回为「等你回复」任务，不自动运行（brain 与外部本地 Agent 可用；省略 session_id 时按 agent+cwd 自动查找） | 否（ACP/managed 隐藏；worker/HTTP hub 调用时拒绝） |
| `wemind_attach_file`   | `source`、`kind?`（`auto`/`image`/`file`/`video`）、`from_task_id?`   | 暂存图片/文件/视频，随当前回合最终回复统一发到微信                                                                                               | 是                                                 |

**边界**：

- `wemind_attach_file` 只暂存，不立即发送：成功回执是“已接收，将随本回合最终回复发出”。同回合最多 20 个、同来源去重；回合停止/取消/异常时丢弃暂存。
- `source` 支持本地绝对路径、相对当前回合工作目录的路径、`file://` 和 `http(s)` URL；`external` 会话拒绝；brain 绑 `brain:<owner>`，worker 按会话任务号或 `from_task_id` 绑定（配置型 worker 必填），必须属于当前 owner 且有活跃回合。
- 大小上限：本地图片 25MB、本地文件/视频 200MB；远程图片 25MB、远程文件/视频默认 200MB（`WECHAT_OUTBOUND_URL_MAX_MB`）。远程下载为简单 http(s)（最多 3 重定向、图片 15s / 文件视频 120s 超时、内存）；敏感文件可被“允许敏感文件”放行（文件/视频类，图片不放行），被拦时返回 `SENSITIVE_FILE` 并记入待补发。
- 最终回复文本里的 Markdown 图片 / 裸链接 / `[附件]` 写法不再解析为媒体，只作为普通文本发送。
- `wemind_task_dispatch` 的 `instruction` 要**写全**：worker 看不到你当前的对话；需要背景就放 `context`（有长度上限）。
- `cwd` 必须是已存在的绝对路径，否则直接报错。
- `wemind_task_inject` 对三种状态都有效：等你回复 → 立即交付；运行中 → 按序排队，当前这步做完后作为下一条 prompt 生效（回执「已记下…等当前这步做完就处理」）；已中断 → 按续跑处理。任务不存在会报“没有 #N 号任务”。
- worker 调用 `wemind_task_inject` 时必须能证明自己是谁：ACP 会话由 WeMind 自动带当前任务编号；配置文件型 worker 复用 MCP 进程时，要显式传 `from_task_id`。配置文件型 worker 的 `wemind_whoami` 只读 MCP 进程 env，任务编号为 `null`；从首轮任务提示里的「你的任务编号是 #N」读编号，或跑 CLI `wemind task-whoami --json`（CLI 还会查父进程链）。worker 不能给自己发消息，也不能结束任务。
- `expects_reply` 只是请对方在合适时用 `task-reply` 回一条，不是强制回执；发送方需要结果时，后续用 `wemind_task_status` 或 CLI `task-show` 查看。
- `wemind_task_stop` 不传 `task_id` 时，只在“恰好一条在跑”时才停；多条会要求指明。
- `wemind_task_handoff` 只拒绝同账号同 agent 正在运行或待开始的同一会话；已有「等你回复」「待电脑继续」或「待继续」任务时会复用原编号（「等你回复」原地更新摘要和最近结果）。同一个 `session_id` 同一时间只能有一个写者，交回前先停掉电脑端。省略 `session_id` 时需同时传 `agent` 和 `cwd`，服务端会查该工作目录最近的本地会话（支持 `pi`、`claude-code`、`codex`、`opencode`）；找不到会提示显式传 `session_id`。

### 从本地 Agent 一句话转到微信

用户不用记命令、查 session id 或复制恢复命令：在已经接好控制 MCP 的本地编码 Agent（`pi`、`claude-code`、`codex`、`opencode` 等）里说「转到手机继续」「转为手机任务」「转为 WeMind 任务」「转为微信任务」「转到微信任务」「我去微信接着做」「手机上继续」等，Agent 会自己调用 `wemind_task_handoff`，把当前工作目录的最近本地会话交给 WeMind。

- Agent 传 `cwd`（当前工作目录）、`agent`（自己的 Agent 名）和 `summary`（一句话摘要）；省略 `session_id` 时服务端自动查找最近本地会话（支持 `pi`、`claude-code`、`codex`、`opencode`；已知会话 ID 时直接传更稳，pi 可传 shell 的 `$PI_SESSION_ID`）。
- 调用前 Agent 应把当前工作停在安全点；交回后的任务状态是「等你回复」，不会自动跑。
- 调用成功后 Agent 应立刻停手、不再修改文件或继续这个任务，并结束本轮回复，明确提醒用户关闭当前本地会话（或至少不要再在这个窗口发消息）。这个工具只移交会话记录，不会关闭本地 Agent 进程；不要尝试用命令杀掉自己，以免回复发不出去。
- Agent 把返回的 `#N` 告诉用户；用户到微信发 `#N 接着做…` 就会接着这个会话继续。多账号时 Agent 传 `account`（或用户自己在微信发对应账号的消息），不传走默认账号。
- 移交后的任务在列表里最近结果显示 `📥 已从电脑端交给 WeMind：<摘要>…`，时长从移交时刻开始算；轮次保持 0、用量显示 `—`，等第一轮在微信继续后由 worker 正常累计/上报。
- 前置条件：WeMind daemon 在跑，本地 Agent 已接上控制 MCP（`wemind control-mcp install --agent <名字>` 或 managed 自动注入），且本地 Agent 能通过 `wemind_task_handoff` 工具调用；没接或没配的 Agent 只能让用户在终端跑 `wemind task-handoff <session-id>`。
- 自动查找失败（例如其它本地 Agent 或自定义会话目录）时，让 Agent 传 `session_id`，或者用 CLI `wemind task-handoff <session-id> --agent <名字> --cwd <目录>`。

任务工具除文本外还会返回 `structuredContent`：`{schemaVersion:1, ok, data|error}`，方便 Agent 直接读编号、投递状态和错误码。当前 MCP SDK 没有 `outputSchema`，所以以 `structuredContent` 为准。

**依据**：`packages/wechat-daemon/src/control-mcp/server/tools.ts`、`packages/wechat-daemon/src/control-mcp/hub/hub-tools.ts`、`packages/wechat-daemon/src/control-mcp/server/task-api.ts`。

## 10.4 派活流程：大脑回合 vs 本地 CLI 派发

**一句话**：大脑通过 MCP 派活有 10 秒反悔窗口；本地 CLI `wemind task` 派活直接开始。外部 MCP 客户端和 worker 不能派发/恢复/结束；外部本地 Agent 可以用移交工具把会话转到微信，worker 不能。

|                  | 大脑回合里                                                    | 本地 CLI / 任务 API（`wemind task` 等） |
| ---------------- | ------------------------------------------------------------- | --------------------------------------- |
| 任务什么时候开始 | 先 `pending`，10 秒后开始                                     | 立即开始                                |
| 用户通知         | 工具结果里有 `MUST_SEND_VERBATIM:` 块，大脑要原样放进最终回复 | daemon 自己发通知                       |
| 用户能反悔吗     | 能，回 `拒绝`                                                 | 不能                                    |
| 关掉自动派活后   | 明确拒绝，让大脑在当前对话做                                  | 不受影响                                |

**外部 MCP 客户端**调用 `wemind_task_dispatch/restore/stop` 会被 hub 拒绝，但可以调用 `wemind_task_handoff` 把本地 Agent 会话交给 WeMind；需要派活或结束任务时由用户在大脑回合或本地 CLI 操作。

**为什么有 `MUST_SEND_VERBATIM`**：派活通知要由大脑的**最终回复**发出去，daemon 不再单独发一条；工具说明里要求“把标记下面那段原样放进回复”，就是为了保证 `#N` 和 10 秒规则一定被用户看到。

**边界**：

- 大脑在派活前应先调 `wemind_daemon_status` 确认 daemon 在跑。
- 临时子任务（Agent 自己支持的 sub-agent）**不是** WeMind 的 `#N` 任务，别混着说。
- 派活工具在“读微信消息”或“临时小活”上不该用。

**依据**：`packages/wechat-daemon/src/control-mcp/server/tools.ts:wemind_task_dispatch`、`packages/wechat-daemon/src/daemon/task-delegation.ts`。

## 10.5 跟进任务

```
wemind_task_list          → 拿到 #N 和状态
wemind_task_status 3      → 看 #3 的详情
wemind_task_inject 3 "用方案 B"
wemind_task_stop 3
wemind_task_stop "all"
wemind_task_restore 3          → 恢复已结束的 #3（只接回原会话，不自动运行）
wemind_task_restore "登录"     → 按关键词搜已结束任务，只列候选
```

**你会看到**：`wemind_task_list` 返回微信里那张任务表（同样的列），外加一份 JSON 方便程序处理。

**边界**：

- 外部 MCP 客户端不能用 `wemind_task_stop` / `restore` / `dispatch`，但可以用 `wemind_task_handoff`；worker 不能用这四个；派活/恢复/结束需要 brain 或本地 CLI。
- `stop` 一个正在跑的任务会**杀进程**；一个“等你回复”的任务只是保留下来，供进程池复用。
- 停任务时如果还有暂存的附件没提交，会一并丢弃，并在结果里告诉你丢了几个。
- 这些操作和微信里发 `任务列表`/`结束任务`/`恢复任务` 是同一套底层逻辑，效果一致。
- `restore` 带编号直接接回原会话（状态变为「等你回复」，不自动运行）；带关键词或不带编号只列候选，不会自动挑一条。
- worker 需要看结果时，用 `task-show <id> --json`，不要假设对方会自动回传。

**依据**：`packages/wechat-daemon/src/control-mcp/server/tools.ts:wemind_task_stop`、`packages/wechat-daemon/src/tasks/task-manager.ts:stopTask`。

## 10.6 安全与开关

| 项                        | 默认        | 说明                                                                                                                                     |
| ------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 监听地址                  | `127.0.0.1` | 账号端点和 hub 都只本机可连                                                                                                              |
| 鉴权                      | 开          | 账号端点 Bearer 在账号目录的 `control-mcp.json`；hub 的持久 token 在 `<根>/control-hub.token`，另有 `<根>/control-hub.port` 记录监听端口 |
| Host/Origin 检查          | 开          | 只接受本机来源；关了鉴权也仍然检查                                                                                                       |
| `WEMIND_CONTROL_MCP=0`    | —           | 完全关掉本地控制端点与 hub 自动启动                                                                                                      |
| `WEMIND_CONTROL_AUTH=0`   | —           | 关掉账号端点 Bearer 鉴权（Host/Origin 仍然生效；hub 始终要求 Bearer）                                                                    |
| `WEMIND_CONTROL_WORKER=0` | 开启        | 关掉 worker 自动注入；worker 仍可用 JSON CLI                                                                                             |
| `WEMIND_CONTROL_ROLE`     | —           | ACP / managed 配置型 brain/worker 由 WeMind 注入 `brain` 或 `worker`；direct 配置型改由首轮系统提示让模型显式传 `role`                   |
| `WEMIND_CONTROL_ACCOUNT`  | —           | ACP / managed 配置型 brain/worker 由 WeMind 注入固定账号 key，必须存在；direct 配置型由提示要求随 `role` 一起显式传固定账号              |
| `WEMIND_CONTROL_HUB_PORT` | `8777`      | 改全局 hub 端口；改完需重启 hub 并更新客户端配置                                                                                         |

**边界**：

- 关鉴权只适合完全信任的本机环境；同一台机器上的其它程序就能派任务、停任务。
- `control-mcp.json` 与 `control-hub.token` 里都有 token，别提交到仓库或发给别人。
- 控制桥只接受 agent 名和纯数据，不接受 `bin`/`args`/`shell`——避免变成任意命令执行。
- **这是防误用，不是强隔离**：同一 OS 用户仍可直接读 runtime token、伪造本地 HTTP。`direct` Agent 如果自己配置了 HTTP 版 `wemind_control`，WeMind 不改用户配置；配置型 direct 的 brain/worker 身份靠模型按首轮提示传 `role`/`account`，不传时 hub 会当外部客户端处理；任何调用方都可以自报 `role=brain`，这只是权限约定，不是安全边界。

**依据**：`packages/wechat-daemon/src/control-mcp/server/server.ts:startControlMcpServer`、`AGENTS.md` 硬约束“控制桥只收 agent 名和纯数据”。

## 10.7 常见问题

| 现象                                  | 原因                             | 怎么办                                                                                         |
| ------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------- |
| 工具全报错“daemon 不可达”             | 目标账号 daemon 没跑             | `wemind start`，再 `wemind_daemon_status`                                                      |
| 工具报找不到账号 / label 对应多个账号 | `account` 写错或 label 重名      | 用 `wemind_account_list` 查看；重名时传 key                                                    |
| 工具报默认账号 daemon 没在跑          | 省略 `account` 走了默认账号      | `wemind start <key>`，或显式传 `account`                                                       |
| hub 401 / 连接被拒绝                  | hub 没跑或 token 不匹配          | `wemind control-mcp hub status`；没跑就 `hub start`；token 变了重新 `print-config` / `install` |
| hub 端口被占                          | 8777 被其它程序占用              | 停掉占用程序，或 `WEMIND_CONTROL_HUB_PORT` 换端口后重启并更新客户端配置                        |
| 工具列表为空 / 握手失败               | 端点或 token 配置不对            | 先用 `wemind_account_list` 或 `wemind_daemon_status` 探活，核对客户端配置                      |
| 403 forbidden origin                  | 客户端带了非本机 Origin          | 用本机客户端；或检查代理设置                                                                   |
| 派活后用户没看到通知                  | 大脑没照 `MUST_SEND_VERBATIM` 做 | 这是模型遵循度问题；重试或换模型                                                               |

**依据**：`packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`、`packages/wechat-daemon/src/control-mcp/server/server.ts`。

## 相关文档

- [接入控制 MCP](../接入方案/接入-控制-MCP.md)：给 Cursor、Claude Desktop 等接上的完整步骤。
- [09 MCP 形态](09-MCP-形态.md)：另一种“让 Agent 收发微信”的形态，两者二选一。
