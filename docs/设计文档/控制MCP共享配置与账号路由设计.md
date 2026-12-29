# 控制 MCP 共享配置与账号路由设计

> 最后核对：2026-12-29

## 背景与目标

控制 MCP 原来有两套入口：每个账号 daemon 的 HTTP 控制服务（`control-mcp.json` 里的地址和 token），以及用 `--key`/`--source` 把某个 stdio proxy 钉死到某个账号或角色的旧配置。它们带来三个问题：

1. 每个账号、每个角色生成的 MCP 配置都不同，Agent 配置要跟着账号增删和 daemon 重启变化。
2. 外部 Agent 想访问多个账号时，只能为每个账号复制一份配置，或者依赖环境变量/命令行参数指定账号。
3. 配置型 Agent 的 `wemind_control` 条目写死了 `--key`/`--source`，升级或切换账号后容易过期，还容易被旧配置误当成别的角色。

目标：

- **固定一份配置**：所有 Agent 共用同一个 HTTP 地址或同一条 stdio 命令；WeMind 重启、停止再启动、升级后配置不变。
- **区分账号和角色**：WeMind 自己启动的 brain/worker 不允许切换账号——ACP 型由进程环境/会话配置固定，配置型 direct 由首轮系统提示要求每次显式传固定 `role` 和 `account`；外部 Agent 用同一份配置，通过工具的可选 `account` 参数选择账号，不传时走默认账号。
- **无状态**：不引入 `wemind_use_account` 之类的会话级选择状态；每次调用显式参数优先，否则默认账号。
- **不耦合第三方应用**：WeMind 只提供固定入口和配置示例，不负责写 magpie 等第三方应用的配置。
- **旧配置不兼容**：`--key`、`--source` 等旧参数和旧配置全部删除；遇到旧参数给出明确升级提示。

## 非目标

- 不把账号或角色当成安全边界；外部 HTTP 客户端仍可指定任意已登记账号（与 CLI 权限一致）。
- 不支持一个 brain/worker 进程切换/操作多个账号。
- 不自动改写已有 Agent 配置文件中的旧条目，升级时需要用户重新安装或更新配置。

## 架构

### 固定 HTTP 入口

- 全局 hub 监听固定地址 `http://127.0.0.1:8777/mcp`（可用 `WEMIND_CONTROL_HUB_PORT` 自定义端口）。
- token 首次生成后持久保存在 `<WEMIND_ROOT>/control-hub.token`，hub 停止/重启、`wemind rebuild`/`upgrade` 都不会更换 token。
- 所有 Agent 的 HTTP 配置相同：`{ type: "http", url: "http://127.0.0.1:8777/mcp", headers: { Authorization: "Bearer <token>" } }`。
- hub 不保存会话级账号选择状态；请求按每次工具调用里的 `account` 参数路由到对应账号 daemon，没有该参数时路由到默认账号。

### 固定 stdio 命令

- 所有客户端共用同一条命令：`wemind control-mcp proxy`，不再接受 `--key`/`--source`。
- proxy 根据进程环境决定身份：
  - `WEMIND_CONTROL_ROLE=brain|worker`：WeMind 自己启动的 brain/worker，角色固定；同时必须带 `WEMIND_CONTROL_ACCOUNT=<账号 key>`，账号固定，工具面不暴露 `account` 参数，也不允许切换账号。
  - 没有上述环境变量：外部客户端，角色为 `external`；工具面提供可选 `account` 参数，省略时走默认账号。
- brain/worker 的条目由 WeMind 在启动或写托管副本时生成，args 始终是 `[cliEntry, "control-mcp", "proxy"]`；ACP 型在会话/进程环境里注入 `WEMIND_CONTROL_ROLE` 和 `WEMIND_CONTROL_ACCOUNT`。
- 配置型 Agent 的 `wemind_control` 配置由 `wemind control-mcp install --agent <name>` 写入固定 HTTP 配置（也支持 `print-config --stdio` 手动配置固定 stdio 命令）。默认 `homeMode=direct` 不写 Agent 配置，brain/worker 使用共享 HTTP 配置时无法靠环境变量固定身份，因此由 WeMind 在首轮系统提示里要求模型显式传 `role`（`brain`/`worker`）和固定 `account`；提示同时提醒，若报角色/账号参数错误就去掉这两个参数重试，避免不支持的模型卡在旧配置上。
- stdio 代理的账号目录：proxy 优先用 `WEMIND_CONTROL_ACCOUNT`，其次由 WeMind 条目传入的 `WECHAT_DATA_DIR` 定位；前台直跑且数据目录不在默认根下时仍能找到账号。hub 收到带 `dataDir` 且未选账号（或选中的就是该目录）的内部请求时，直接按该目录的 `control-mcp.json` 路由。

### 账号与角色解析

| 调用来源          | 角色       | 账号来源                                                                                                | 工具面                                                                  |
| ----------------- | ---------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| WeMind brain      | `brain`    | ACP：`WEMIND_CONTROL_ACCOUNT`（进程/会话注入）；配置型 direct：首轮提示 + 显式 `role=brain`、`account`  | 该账号工具，隐藏 `account` 参数                                         |
| WeMind worker     | `worker`   | ACP：`WEMIND_CONTROL_ACCOUNT`（进程/会话注入）；配置型 direct：首轮提示 + 显式 `role=worker`、`account` | 该账号工具，隐藏 `account` 参数，并过滤掉 dispatch/restore/handoff/stop |
| 外部 HTTP 客户端  | `external` | 工具参数 `account`（key 或 label），否则默认账号                                                        | 全部账号相关工具 + `wemind_account_list`                                |
| 外部 stdio 客户端 | `external` | 同外部 HTTP                                                                                             | 同外部 HTTP                                                             |

- `account` 参数只出现在未固定账号的 hub 工具面；`wemind_account_list` 也只在未固定账号时提供。
- 默认账号沿用现有账号体系：注册的第一个账号自动成为默认账号；`wemind set-default <key>` 可修改；登录第二个账号时提示当前默认账号并询问是否切换。
- hub 把每次调用路由到目标账号 daemon 的 `/mcp`，只转发一次，不跨账号重试；目标账号 daemon 没运行时返回明确错误。
- 请求上下文头只保留 `x-wemind-cwd`（项目作用域），忽略外部传入的 `x-wemind-source`/`x-wemind-task-id`，防止伪造角色或任务身份。
- 配置型 direct 的 brain/worker 与外部客户端共用同一份 HTTP 配置，身份靠模型按首轮提示显式传参；hub 按 `role` 过滤工具面（worker 禁用 dispatch/restore/handoff/stop），`wemind_account_list` 和可切换 `account` 只对未固定角色/账号的外部客户端开放。它用于让配置型 Agent 遵循固定账号，不是安全边界。
- stdio proxy 只从受信任的进程环境读取身份：只有 `WEMIND_CONTROL_ROLE=brain|worker` 时才读 `WEMIND_CONTROL_ACCOUNT`，只有 `worker` 才读 `WEMIND_TASK_ID`；外部 Agent 启动的孙进程即使残留账号/任务环境变量也不会被当成内部 worker。

### 工具目录与角色过滤

- daemon 控制 MCP 与 hub 共用 `control-mcp/shared/tool-catalog.ts` 的工具定义、描述和 schema。
- 默认沿用 MCP SDK 的非 strict 行为（忽略多余字段），只有历史上就是 strict 的 `wemind_attach_file` 保持 strict。
- worker 工具面与 daemon 的 worker 控制 MCP 一致：不提供 `wemind_task_dispatch`、`wemind_task_restore`、`wemind_task_handoff`、`wemind_task_stop`；`wemind_task_inject` 要求 `from_task_id` 校验。

### 配置安装与状态

- `wemind control-mcp print-config [--http|--stdio]`：打印固定 HTTP 或固定 stdio 配置；不再支持 `--key`。
- `wemind control-mcp install --agent <name> [--dry-run] [--json]`：写入固定 HTTP 配置；`--dry-run` 不启动 hub。
- `wemind control-mcp status --agent <name> [--json]`：比较当前条目与固定入口；hub 停止时用持久化的端口/token 还原同一条目，不误报过期。
- `wemind control-mcp remove --agent <name> [--json]`：移除条目，不触碰其它 MCP。
- 旧配置里残留 `--key`/`--source` 时，`proxy` 不再解析它们，返回明确错误：旧配置已失效，请重新运行 `wemind control-mcp install --agent <名字>` 或按文档更新为固定命令。

## 兼容性与升级

- `WECHAT_DATA_DIR` 未放弃兼容：brain/worker 的托管 stdio 条目把它传给 proxy；代理与控制 hub 的请求上下文都支持带 `dataDir`，前台直跑且数据目录不在默认根下时仍能按目录找账号。
- 旧 `--key`/`--source` 配置不兼容：升级后旧 stdio 条目会启动失败并提示重新安装；不自动改写用户配置。
- 旧 HTTP 配置里的 token 继续有效：hub 首次启动时会把旧 `control-hub.json` 里的 token 迁移到 `control-hub.token`（如果独立 token 文件还不存在），避免所有旧 HTTP 配置升级后 401。
- WeMind 托管的 brain/worker 条目在启动或写副本时自动换成固定命令 + 环境变量，不需要用户手动改。

## 安全

- HTTP hub 仍只监听本机回环地址，Bearer token 校验；token 文件权限 0600。
- 外部 HTTP 请求的 `x-wemind-*` 身份头不被信任；账号选择只来自工具参数并路由到对应账号的已登记 runtime。
- 固定账号的内部 brain/worker 不能通过参数切换账号；worker 工具面过滤掉派发/结束类工具。

## 实测验证

### 真实 Agent 端到端实测（2026-12-29）

在临时 `WEMIND_HOME`、临时账号数据（默认 `acct-a`，含 `acct-a`/`acct-b`）和端口 `18777` 下，通过临时目录或单次命令参数接入固定控制 MCP，让真实 Agent 调用 `wemind_account_list`；未改动真实 `~/.wemind` 和各 Agent 现有配置。

| Agent              | 版本    | 接入方式                                                                     | 结果                                             |
| ------------------ | ------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| pi                 | 1.12.0  | HTTP 固定配置（`print-config --http`，`type:http`）写入临时 `mcp.json`       | 通过；返回默认账号和两个账号                     |
| OpenCode           | 2.6.7   | HTTP 固定配置（`mcp.servers.wemind_control`，`type:remote`）                 | 通过；`mcp connected tools=22`，返回同样账号列表 |
| Codex              | 0.180.0 | 固定 stdio `node <cli.js> control-mcp proxy`，命令参数注入临时 `WEMIND_HOME` | 通过；返回同样账号列表                           |
| Gemini CLI         | 0.74.1  | 固定 HTTP 条目（`type:http`，`url`）写入临时 `settings.json`                 | 通过；返回同样账号列表                           |
| Cline              | 3.0.77  | 原生配置 `type:streamableHttp`，`CLINE_MCP_SETTINGS_PATH` 指向临时配置       | 通过；`toolCallCount:1`，返回同样账号列表        |
| GitHub Copilot CLI | 1.0.129 | `--additional-mcp-config` 加载固定 HTTP 配置                                 | 通过；返回同样账号列表                           |
| Claude Code        | 2.1.358 | 临时 Claude 配置目录 + `--mcp-config` 固定 HTTP 配置                         | 通过；返回同样账号列表                           |

各 Agent 实测均使用本机现有模型/网关，部分需要临时覆盖默认模型（默认模型名已失效或不可用，与本改动无关）：OpenCode `tencent/hy4.1-flash`、Codex `auto/deepseek-v4.1-flash`、Gemini `auto/hy4.1-flash`、Cline `workbuddy-ai/deepseek-v4.1-flash`、Copilot `magpie/auto/deepseek-v4.1-flash`、pi 沿用现有默认模型。Claude Code 实测时临时把配置里的 `ANTHROPIC_BASE_URL` 改到可用网关 `http://127.0.0.1:3425`；本机真实 `~/.claude/settings.json` 当前指向 `http://127.0.0.1:18787/bili/http://127.0.0.1:3425`，18787 未监听，按原配置运行会超时。

实测发现并已修复的安装格式差距：

- Cline：Agent 定义新增 `mcpHttpType: "streamableHttp"`，direct 安装路径改为 `catalogFile` 指向的 `data/settings/cline_mcp_settings.json`（保留 managed 副本的 `CLINE_MCP_SETTINGS_PATH` 方式）；`config-install.test.ts` 覆盖写出的类型和路径。
- OpenCode：Agent 定义新增 `mcpHttpType: "remote"`，安装到 `mcp.servers.wemind_control` 并写 `type:remote`；`config-install.test.ts` 覆盖。容器形状本来就是对的，不是 `mcp.servers` 问题。

### CLI 与自动化测试

2026-12-29 在临时 `WEMIND_HOME`、端口 `18777` 下用构建后的 `packages/wechat-daemon/dist/cli.js` 实测：

- `wemind control-mcp print-config --stdio`：输出固定 `node <cli.js> control-mcp proxy`，无 `--key` / `--source`。
- `wemind control-mcp print-config --key abc`、`wemind control-mcp proxy --source brain`：均退出码 1，并提示「旧版 --key/--source 配置已不再支持：请重新运行 wemind control-mcp install --agent <名字> 更新配置，或按文档使用固定命令 wemind control-mcp proxy。」
- `wemind control-mcp hub start --json` → 已启动；`print-config --http` 输出固定 `http://127.0.0.1:18777/mcp` + Bearer token；`hub status --json` 返回 `running: true`；`hub stop --json` 正常停止；token 持久化在 `control-hub.token`。
- 自动化测试：第一轮 `npx vitest run` 覆盖 `hub.test.ts`、`cli-control-mcp.test.ts`、`config-install.test.ts`、`mcp-brain-control.test.ts`、`pi.test.ts`、`boundaries.test.ts`，6 个文件 55 项全部通过；评审修复后定向跑 7 个测试文件 87 项全部通过（新增配置型 direct 固定角色/账号过滤、worker 工具描述、旧环境变量隔离、dataDir 路由、Cline/OpenCode 格式等用例）。
- `npm run docs:tables` 通过；评审修复后 `npm run verify` 全部通过（197 个测试文件，2183 项通过 / 8 项跳过，含类型检查、lint、格式、文档守卫）。

## 关键文件

- `packages/wechat-daemon/src/control-mcp/hub/hub-tools.ts`、`router.ts`、`state.ts`、`service.ts`
- `packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`
- `packages/wechat-daemon/src/control-mcp/shared/tool-catalog.ts`、`protocol.ts`、`instructions.ts`
- `packages/wechat-daemon/src/cli/subcommands/cli-control-mcp.ts`
- `packages/wechat-daemon/src/control-mcp/config-install.ts`
- `packages/wechat-daemon/src/agents/managed/mcp-brain.ts`、`mcp-worker.ts`
- `packages/wechat-daemon/src/tasks/worker-acp.ts`
