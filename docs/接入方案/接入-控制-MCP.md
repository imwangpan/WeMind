# 接入控制 MCP（本机 Agent 管理 WeMind 任务）

> 最后核对：2026-12-29
>
> 适用：WeMind daemon（`wemind`）正在运行，你想让 brain 之外的 Agent——Claude Desktop、Cursor、OpenCode、自己的脚本——查询/派发/回复/结束这台机器上的 WeMind 任务。
>
> 不适用：让 Agent 直接收发微信。那种场景用 [`@wemind/wechat-mcp`](接入其它-ACP-Agent.md) 的 `wemind-mcp`，它自己长轮询微信，不需要 daemon。两种形态共用同一个 bot token 时**只能二选一**。
>
> 只想查工具怎么用、边界是什么：看[功能手册 10](../功能手册/10-控制-MCP.md)。本文只讲“怎么把它接上”。

## 1. 它是什么

```text
Claude Desktop / Cursor / brain
        │  stdio（bridge）或 HTTP（直连）
        ▼
wemind control-mcp proxy  ── 127.0.0.1 + Bearer ──►  daemon 内的控制 MCP 端点
                                                    │
                                                    ├─ 任务表（tasks.json）
                                                    ├─ worker 进程池
                                                    └─ 微信发送通道（结果仍推给登录者）
```

- **daemon 是唯一持有微信连接、任务表、worker 池和发送通道的进程**；控制 MCP 只是它的本地面。
- `wemind control-mcp proxy` 是随 CLI 提供的 **stdio bridge**：读 daemon 写的 `control-mcp.json`，把 `tools/list` / `tools/call` 原样转发。
- 支持 Streamable HTTP 的客户端可以跳过 bridge，直接连本地端点。
- 它**不**轮询微信、不持有 bot token、不暴露 `get_messages` / `send_text_message`，所以不会和 daemon 抢消息。

## 2. 前提

1. daemon 已启动：`wemind start`（或 `wemind login --start`）。
2. 控制端点默认开启；如果设过 `WEMIND_CONTROL_MCP=0`，先去掉。
3. 需要访问**登录者自己的任务**：工具只操作当前 daemon 的 `owner`，不能跨账号。

`print-config --stdio` 只生成配置，不需要 daemon 在跑；proxy 本身也可以先启动，首次工具调用时才需要 daemon。

daemon 启动后会在账号目录写：

```text
<账号目录>/control-mcp.json   # {protocol,pid,url,token,auth,version,startedAt}；POSIX 0600，Windows 依赖用户目录 ACL
```

daemon 退出时删除。bridge 默认读这个文件；也可以手动指定 URL/token。daemon 重启后 token 会变，bridge 在下一次调用时重新读取并重连；失败的那一次调用重试即可。

### 2.1 直接打印配置

打印现成配置：

```bash
wemind control-mcp print-config          # HTTP 直连，带 Authorization
wemind control-mcp print-config --stdio  # stdio proxy 配置，不写 token
wemind control-mcp proxy                 # 启动 stdio proxy（由客户端拉起）
wemind control-mcp instructions          # 打印给 Agent 看的说明
wemind control-mcp install --agent pi    # 配置型 Agent：写一次 wemind_control；managed 自动写副本
wemind control-mcp status --agent pi     # 查看是否已安装
wemind control-mcp remove --agent pi     # 卸载
wemind control-mcp print-config --key <key|label>  # 指定账号；省略用默认账号
```

输出可以直接贴进支持 `mcpServers` 的客户端配置。`WEMIND_CONTROL_AUTH=0` 时 HTTP 配置会自动省略 `Authorization`。HTTP 模式会先探活 `/health` 并核对 pid；runtime 文件还在但 daemon 已退出时直接报错，不会打印旧 token。`--stdio --key <key|label>` 会把账号写进 proxy 的 `args`；当前 shell 的 `WEMIND_HOME` / `WECHAT_DATA_DIR` / `WEMIND_CONTROL_RUNTIME` 会写进配置的 `env`，避免客户端启动 proxy 时丢失账号上下文。

## 3. 接法一：stdio proxy（兼容性最好）

适合 Claude Desktop、Cursor 等“客户端拉起子进程”的 MCP 配置。先安装 CLI（`npm i -g @wemind/cli`），确保 `wemind` 在 PATH 上；然后让 `wemind control-mcp print-config --stdio` 打印配置。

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

proxy 启动时**不连接** daemon：MCP 客户端可以先起、daemon 后起；首次 `tools/list` / `tools/call` 才会连接并在失败时返回可操作错误。daemon 重启后下一次 `tools/list` 会自动重读 `control-mcp.json` 并重连；失败的 `tools/call` 重试一次即可。

bridge 的环境变量（可选）：

| 变量                     | 说明                                                  |
| ------------------------ | ----------------------------------------------------- |
| `WEMIND_CONTROL_URL`     | 完整 MCP 地址，如 `http://127.0.0.1:54321/mcp`        |
| `WEMIND_CONTROL_TOKEN`   | 与 URL 配套的 Bearer token；**两个必须同时设置**      |
| `WEMIND_CONTROL_RUNTIME` | 直接指定 `control-mcp.json` 路径，优先于账号目录      |
| `WEMIND_HOME`            | WeMind 数据根目录；自定义账号根目录时随配置传给 proxy |
| `WECHAT_DATA_DIR`        | 账号数据目录；不设时按 `WECHAT_ACCOUNT` 推导          |

### 3.1 brain 自动注入（默认开启）

brain 是 daemon 启动的 ACP Agent。daemon 在建立 ACP 会话时，会通过 `activeMcpServers()` 自动把 `wemind_control` 这个 stdio proxy 条目加进 `session/new`（以及 `session/load` / `session/resume`）的 `mcpServers`：

- `direct`：ACP 型只影响本次 ACP 会话，不写 Agent 的真实配置文件；config 型走下面的 `install`；
- `managed`：ACP 型直接下发；`mcpDelivery: "config"` 的 Agent（pi / Copilot）由 `ensureBrainHome()` → `applyBrainCopy()` 把 `wemind_control` 写进账号副本的 MCP 配置，关闭 `WEMIND_CONTROL_BRAIN=0` / `WEMIND_CONTROL_MCP=0` 时删除旧条目；
- 关闭：`WEMIND_CONTROL_BRAIN=0`（只关 brain 注入，外部 MCP 不受影响）；
- 旧会话：如果当前会话已经建立、加载时没有这个条目，发一次「新会话」即可。

brain 回合内调用 `wemind_task_dispatch` 会先进入 **10 秒 `pending`**，工具返回 `MUST_SEND_VERBATIM` 标记下方那段；brain 把它作为最终回复发出后 daemon 才开始计时，用户回「拒绝」就取消任务并让 brain 在当前对话继续；不回则自动开始。`wechat-settings.json` 的 `delegation: "off"` 只关 brain 自动派发，外部 MCP 仍可正常派发。

如果不想用 ACP 自动注入，仍可手动配置：用 `wemind control-mcp print-config --stdio` 生成条目，按 Agent 的 MCP 配置方式加进去，重开会话后让它先调 `wemind_help`。不要把 `wemind-mcp` 配给 brain。那是另一个微信 poller。

**worker 的自动注入（2026-12-07）**：daemon 给 ACP worker 建会话时也会下发 `wemind_control`，但 `--source worker`：worker 只看到列任务、看详情、补话三个任务工具，`wemind_task_dispatch` / `wemind_task_stop` 不注册。`managed` 的配置文件型 worker 会在副本里拿到同样的条目；`WEMIND_CONTROL_WORKER=0` / `WEMIND_CONTROL_MCP=0` 可关闭。worker 之间不直连，所有消息仍由 daemon 排队、投递和审计。

worker 的 ACP 会话控制条目会把当前任务编号放进这次 MCP 进程的 `WEMIND_TASK_ID`；连接复用时不把编号放进 worker 主进程 env。配置文件型 worker 的 MCP 进程可能复用，因此 `wemind_task_inject` 需要显式 `from_task_id`，CLI 对应 `--from <编号>`。不传会返回 `worker_identity_required`；给自己发消息返回 `self_message_forbidden`。

### 3.2 配置型 Agent（direct 下写一次）

`pi`、Copilot 这类 Agent 不读 ACP `session/new.mcpServers`，只在启动时读自己的 MCP 配置文件。`managed` 下不用管；`direct` 下执行一次：

```bash
wemind control-mcp install --agent pi          # 默认账号
wemind control-mcp install --agent copilot --key <key|label>
wemind control-mcp status --agent pi
wemind control-mcp remove --agent pi
```

- 写入前生成 `<配置文件>.wemind-backup-<时间戳>`；由 `McpAdapter` 严格读取 + 原子写，保留其它 MCP 和配置键；文件语法坏了直接报错，不覆盖。
- 自定义了 `WEMIND_HOME` / `WECHAT_DATA_DIR` / `WEMIND_CONTROL_RUNTIME` 时，install 会把这些值一并写进条目的 `env`；MCP 客户端不会继承你当前 shell 的环境，靠这份 env 才能找到同一个 daemon。
- 条目形状是 `{ command: <node>, args: [<dist/cli.js>, "control-mcp", "proxy", "--key", <key>] }`；不写 token，proxy 读 runtime 自动重连。
- 多个账号共用同一个 Agent 真实 home 时，`--key` 决定连哪个 daemon；默认账号可省略。换账号就再 install 一次。
- 配置型 Agent 只在启动/新会话时读配置；写完要重启该 Agent（或发「新会话」）。
- 只支持 `mcpDelivery: "config"` 的 Agent；`acp` 型请直接用自动注入，`managed` 会自动写副本，不需要 install。

这条路径刻意不自动执行：`direct` 模式下 daemon 不偷偷改 Agent 的真实配置，把写入时机交给用户。

## 4. 接法二：HTTP 直连

支持 Streamable HTTP 的客户端可以直接连：

```json
{
  "mcpServers": {
    "wemind_control": {
      "type": "http",
      "url": "http://127.0.0.1:54321/mcp",
      "headers": {
        "Authorization": "Bearer <control-mcp.json 里的 token>"
      }
    }
  }
}
```

- 只绑 `127.0.0.1`，不要改写成 `0.0.0.0`。
- `/health`（GET/HEAD）不需要 token，返回 `{ok,protocol,version,pid}`，可用于探活。
- 远程访问当前**不做**；以后要远程再上 gateway/TLS，不要直接把端口暴露到公网。

## 5. 工具

| 工具                   | 参数                                                                   | 返回 / 行为                                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `wemind_help`          | 无                                                                     | 返回本页的使用说明（前提、接法、工具、委派流程）                                                                                       |
| `wemind_whoami`        | 无                                                                     | 返回当前控制 MCP 的 `from_task_id`、`can_dispatch`、`owner`、`source`                                                                  |
| `wemind_daemon_status` | 无                                                                     | daemon 版本、pid、登录者、数据目录、任务计数                                                                                           |
| `wemind_task_list`     | 无                                                                     | 文本任务表 + JSON；含编号、agent、状态、轮次、cwd、最近结果                                                                            |
| `wemind_task_status`   | `task_id`                                                              | 单条任务详情                                                                                                                           |
| `wemind_task_dispatch` | `instruction`，可选 `context` / `agent` / `cwd`                        | 返回 `task_id` 和 `MUST_SEND_VERBATIM` 标记下方那段；brain 回合内先进入 10 秒 `pending`，外部 MCP 立即执行；结果仍推给微信登录者       |
| `wemind_task_inject`   | `task_id` + `text`，可选 `expects_reply` / `from_task_id`              | 给任务补话：等你回复 → 立即交付；运行中 → 排队进下一轮；已中断 → 续跑；worker 必须带自己的任务身份                                     |
| `wemind_task_stop`     | 可选 `task_id`（数字或 `"all"`）                                       | 结束一条/全部；正在跑的任务会被杀，等回复的任务保留给池复用                                                                            |
| `wemind_task_handoff`  | `session_id`，可选 `agent` / `cwd` / `summary` / `requestId`           | 把电脑上的本地 Agent 会话交给 WeMind，接回为「等你回复」任务（不自动运行）；同会话已有活跃任务会拒绝，已有「待电脑继续」任务则复用编号 |
| `wemind_attach_file`   | `source`，可选 `kind`（`auto`/`image`/`file`/`video`）/ `from_task_id` | 把本地/相对路径/`file://`/http(s) 文件、图片或视频暂存到当前回合，随最终回复统一发出；仅暂存，停止/异常时丢弃                          |
| `wemind_agent_guide`   | 可选 `format`（`text`/`json`）                                         | 返回本机接入指南（同 `agent guide`，含本机命令前缀与给 Agent 的一句话模板）                                                            |
| `wemind_agent_spec`    | 可选 `format`（`markdown`/`json`）                                     | 返回自定义 Agent 定义的字段表（`agent spec` 的 MCP 版；`json` 含 JSON Schema）                                                         |
| `wemind_agent_list`    | 无                                                                     | 列出本机 Agent 定义：来源（内置/本机/包）、可用性、最近一条探测记录                                                                    |
| `wemind_agent_check`   | `target`（已安装的定义名，或 `.json` 文件路径）                        | 只做 schema 校验与定义摘要，**不 spawn 进程**（避免 MCP 调用卡住）                                                                     |

四个 `wemind_agent_*` 工具是只读的：写盘与换脑仍走 CLI（`agent add` / `brain switch`），MCP 不提供。

`wemind_attach_file` 是当前唯一的出站媒体入口：最终回复里的 Markdown 图片 / 附件链接不再解析。`source` 支持本地绝对/相对路径（相对当前回合 cwd）、`file://`、`http(s)` URL；单回合最多 20 个，同来源去重。`external` 会话拒绝；brain 绑定 `brain:<owner>` 活跃回合；worker 用会话任务号或 `from_task_id` 绑定（配置型 worker 必填），必须属于当前 owner。敏感文件返回 `SENSITIVE_FILE` 并记入待补发；成功只表示“已接收，将随最终回复发出”，不是已发送。

控制 MCP 的进程角色优先级：`WEMIND_CONTROL_ROLE=brain|worker`（daemon 注入的 stdio proxy 自带）优先于启动参数和 `x-wemind-source`；`WEMIND_TASK_ID` 仍会作为 `x-wemind-task-id` 传给 daemon。

`wemind_task_handoff` 的 `session_id` 必须非空；同一个 `sessionId` 同一时间只能有一个写者（电脑端与 WeMind 不能同时写），交回电脑用微信指令「电脑继续 <编号>」。

`instruction` 上限 4000 字，给已有任务补话的 `text` 上限 16000 字。worker **看不到当前对话**，所以指令要自包含：目标、输入、输出位置、验收标准；需要少量聊天背景时用 `context`（同样上限 4000 字），不要整段粘贴聊天记录。`cwd` 必须是已存在的绝对目录；UNC/网络路径会被拒绝。

任务工具同时返回 `content`（中文文本）和 `structuredContent`（`{schemaVersion:1, ok, data|error}`）；当前 MCP SDK 没有 `outputSchema`，以 `structuredContent` 为准。worker 的协作消息返回的是投递回执（`immediate` / `queued` / `resumed`），不是目标任务的结果；要结果就让对方 `task-reply`，或稍后查 `wemind_task_status` / CLI `task-show`。

brain 回合内的派发默认进入 10 秒 `pending`：工具返回 `MUST_SEND_VERBATIM` 标记下方那段，brain 作为最终回复发出后 daemon 才开始计时；用户回「拒绝」会取消并让 brain 在当前对话继续，不回则自动开始。`wechat-settings.json` 的 `delegation: "off"` 只关 brain 自动派发，外部 MCP 不受影响。

示例（Agent 侧调用意图）：

```text
先调 wemind_task_list 看有没有在跑的任务；
再调 wemind_task_dispatch，instruction = "把 docs/ 下所有断链修掉，输出修改清单到 /tmp/links.md"；
拿到 task_id 后告诉用户“已派发 #7，结果会发到微信”。
```

## 6. 安全边界（本地同用户，从简但不裸奔）

- 只监听 `127.0.0.1`；Bearer token 每次 daemon 启动随机生成，写在 `control-mcp.json`（POSIX 0600；Windows 依赖用户目录 ACL）。
- 本机同用户、只想省掉 token 时，给 **daemon** 设 `WEMIND_CONTROL_AUTH=0`（`false`/`off`/`no` 等价）：关闭 Bearer，只保留 Host/Origin 校验；`print-config` 不再输出 `Authorization`。bridge 仍然可以带 token，服务端会忽略。
- 校验 Host 为 `127.0.0.1` / `localhost` / `[::1]`，Origin 为本地或 `null`；请求体上限 4 MiB。
- 工具只接收纯数据：没有 `user` / `bin` / `args` / `shell` 参数；操作对象永远是 daemon 的 `owner`。
- 不暴露微信收发工具，避免第二个 poller / 回环。
- 本机同用户的其它进程本来就能读账号目录；token 主要防误连和跨机访问，不是强隔离。
- **worker 角色不是强隔离**：`WEMIND_CONTROL_ROLE` 只约束 WeMind 注入的 stdio proxy；`direct` Agent 自己配置的 HTTP 版 `wemind_control` 不会被 env 降权。需要强隔离时用独立 OS 用户、容器或任务级 token。

## 7. 故障排查

| 现象                                                     | 处理                                                                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wemind control-mcp proxy` 提示找不到 `control-mcp.json` | 先 `wemind start`；确认 `WEMIND_CONTROL_MCP` 不是 `0`                                                                                                   |
| HTTP 401                                                 | token 不是当前 daemon 的；bridge 会在下一次调用时重读 `control-mcp.json`；如果 daemon 设了 `WEMIND_CONTROL_AUTH=0`，不要再带 Authorization 或重启客户端 |
| 连接被拒绝                                               | daemon 已退出或端口已关；启动 daemon 后重试，bridge 会自动重连                                                                                          |
| 工具返回“没有 #N 号任务”                                 | 编号属于当前登录者；任务已结束或换了账号                                                                                                                |
| 工具列表为空 / 握手失败                                  | 先用 `wemind_daemon_status` 探活；确认 bridge 与 daemon 是同一账号目录                                                                                  |

## 8. 与 `wemind-mcp` 的区别

|             | `wemind-mcp`（`@wemind/wechat-mcp`） | `wemind control-mcp proxy`（随 `@wemind/cli`） |
| ----------- | ------------------------------------ | ---------------------------------------------- |
| 谁连微信    | 它自己长轮询                         | daemon                                         |
| 需要 daemon | 不需要（且不能同时跑）               | 必须                                           |
| 主要能力    | 收消息 / 发消息 / 媒体               | 查任务 / 派任务 / 回复任务 / 结束任务          |
| 谁生成回复  | 客户端 Agent                         | daemon 的 brain 或 worker                      |
| 典型客户端  | 任意 MCP 客户端                      | brain、Claude Desktop、Cursor、本机脚本        |

控制 MCP 是 daemon 的“管理插座”，不是第三种接微信形态。
