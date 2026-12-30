# 控制 MCP 共享配置与账号路由设计

> 最后核对：2026-12-30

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
- 所有 Agent 的 HTTP 配置使用同一个 hub 地址和 token；`type` 缺省 `http`，按 Agent 的 `mcpHttpType` 可能是 `streamableHttp`（Cline）或 `remote`（OpenCode）：`{ type: "http|streamableHttp|remote", url: "http://127.0.0.1:8777/mcp", headers: { Authorization: "Bearer <token>" } }`。
- hub 不保存会话级账号选择状态；请求按每次工具调用里的 `account` 参数路由到对应账号 daemon，没有该参数时路由到默认账号。

### 固定 stdio 命令

- 所有客户端共用同一条命令：`wemind control-mcp proxy`，不再接受 `--key`/`--source`。
- proxy 根据进程环境决定身份：
  - `WEMIND_CONTROL_ROLE=brain|worker`：WeMind 自己启动的 brain/worker，角色固定；同时必须带 `WEMIND_CONTROL_ACCOUNT=<账号 key>`，账号固定，工具面不暴露 `account` 参数，也不允许切换账号。
  - 没有上述环境变量：外部客户端，角色为 `external`；工具面提供可选 `account` 参数，省略时走默认账号。
- brain/worker 的条目由 WeMind 在启动或写托管副本时生成，args 始终是 `[cliEntry, "control-mcp", "proxy"]`；ACP 型在会话/进程环境里注入 `WEMIND_CONTROL_ROLE` 和 `WEMIND_CONTROL_ACCOUNT`。
- 配置型 Agent 的 `wemind_control` 配置由 `wemind control-mcp install --agent <name>` 写入固定 HTTP 配置（也支持 `print-config --stdio` 手动配置固定 stdio 命令）。默认 `homeMode=direct` 不写 Agent 配置，brain/worker 使用共享 HTTP 配置时无法靠环境变量固定身份，因此由 WeMind 在首轮系统提示里要求模型显式传 `role`（`brain`/`worker`）和固定 `account`；提示同时说明只有错误明确表示 role/account 是不被接受的参数（当前连接已固定身份）时，才在该次调用去掉这两个参数；权限或业务错误不要去掉。
- stdio 代理的账号目录：内部 brain/worker 优先用 `WEMIND_CONTROL_ACCOUNT`，并由 WeMind 条目传入的 `WECHAT_DATA_DIR` 定位；前台直跑且数据目录不在默认根下时仍能找到账号。外部 stdio 代理不读 `WECHAT_DATA_DIR`，统一走账号注册表/默认账号；只有内部 brain/worker 的请求允许按 `dataDir` 直接读该目录的 `control-mcp.json`。

### 账号与角色解析

| 调用来源          | 角色       | 账号来源                                                                                                        | 工具面                                                                                                                                                                                  |
| ----------------- | ---------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WeMind brain      | `brain`    | ACP/managed：`WEMIND_CONTROL_ACCOUNT`（进程/会话注入）；配置型 direct：首轮提示 + 显式 `role=brain`、`account`  | ACP/managed 固定身份：该账号工具，隐藏 `account` 且不暴露 `wemind_account_list`；配置型 direct 走 HTTP hub：列表是全量工具，调用时按 `role=brain` + `account` 路由并允许 brain 专用工具 |
| WeMind worker     | `worker`   | ACP/managed：`WEMIND_CONTROL_ACCOUNT`（进程/会话注入）；配置型 direct：首轮提示 + 显式 `role=worker`、`account` | ACP/managed 固定身份：该账号工具，隐藏 `account`，工具列表里不含 dispatch/restore/stop/handoff；配置型 direct 走 HTTP hub：列表是全量工具，这些工具在调用时被拒绝                       |
| 外部 HTTP 客户端  | `external` | 工具参数 `account`（key 或 label），否则默认账号                                                                | 受限工具集（不含 dispatch/restore/stop），但可用 `wemind_task_handoff` 移交本地 Agent 会话；带 `account`/`role` 参数 + `wemind_account_list`；`role` 可省略或传 `external`              |
| 外部 stdio 客户端 | `external` | 同外部 HTTP                                                                                                     | 同外部 HTTP（未设置 `WEMIND_CONTROL_ROLE` 时）                                                                                                                                          |

- `account` 参数只出现在未固定账号的工具面；`wemind_account_list` 也只在未固定账号时提供。ACP/managed 的固定 stdio 身份没有 `account`、不暴露账号列表；HTTP hub 始终是共享工具面（含 `account`/`role` 参数与 `wemind_account_list`）。
- 默认账号沿用现有账号体系：注册的第一个账号自动成为默认账号；`wemind set-default <key>` 可修改；登录第二个账号时提示当前默认账号并询问是否切换。
- hub 把每次调用路由到目标账号 daemon 的 `/mcp`，只转发一次，不跨账号重试；目标账号 daemon 没运行时返回明确错误。
- 请求上下文头只保留 `x-wemind-cwd`（项目作用域），忽略外部传入的 `x-wemind-source`/`x-wemind-task-id`，防止伪造角色或任务身份。
- 每次调用按 `role` 判权：只有 `brain` 能用 `wemind_task_dispatch`、`wemind_task_restore`、`wemind_task_stop`；`wemind_task_handoff` 允许 `brain` 与外部本地 Agent（`role` 省略或 `external`），`worker` 不能调用。`role=brain`/`worker` 必须同时传 `account`，缺 `account` 报错；`role=external` 或省略时 `account` 可选，省略走默认账号。
- 配置型 direct 的 brain/worker 与外部客户端共用同一份 HTTP 配置，身份只能靠模型按首轮提示在每次工具调用里显式传 `role`/`account`。HTTP hub 在 `tools/list` 阶段拿不到角色，所以列表仍是全量工具；按 `role` 的判权只发生在 `tools/call`：非 `brain` 调用 dispatch/restore/stop 会返回「仅 brain 角色可用」，`worker` 调用 handoff 会被拒，外部调用 handoff 正常路由。它用于让配置型 Agent 遵循固定账号；任何调用方（包括外部客户端）都可以自报 `role=brain`，所以它只是权限约定，不是安全边界。强隔离需要独立 OS 用户、容器或任务级 token。
- stdio proxy 只从受信任的进程环境读取身份：只有 `WEMIND_CONTROL_ROLE=brain|worker` 时才读 `WEMIND_CONTROL_ACCOUNT`，只有 `worker` 才读 `WEMIND_TASK_ID`；外部 Agent 启动的孙进程即使残留账号/任务环境变量也不会被当成内部 worker。

### 工具目录与角色过滤

- daemon 控制 MCP 与 hub 共用 `control-mcp/shared/tool-catalog.ts` 的工具定义、描述和 schema。
- 默认沿用 MCP SDK 的非 strict 行为（忽略多余字段），只有历史上就是 strict 的 `wemind_attach_file` 保持 strict。
- ACP/managed 固定 stdio 身份的 worker 工具面与 daemon 的 worker 控制 MCP 一致：不提供 `wemind_task_dispatch`、`wemind_task_restore`、`wemind_task_handoff`、`wemind_task_stop`；`wemind_task_inject` 要求 `from_task_id` 校验。
- HTTP hub 共享配置下 `tools/list` 始终返回全量工具列表（含 brain 专用的 dispatch/restore/stop、外部可用的 handoff 和 `wemind_account_list`）；dispatch/restore/stop 只有 `role=brain` 能调用，handoff 允许 `role=brain`、`external` 和未传 `role` 的外部客户端，`worker` 调用时由 hub 在 `tools/call` 拒绝。

### 配置安装与状态

- `wemind control-mcp print-config [--http|--stdio] [--agent <name>]`：打印固定 HTTP 或固定 stdio 配置；`--http --agent <name>` 按该 Agent 的 `mcpHttpType` 输出 `type`（Cline `streamableHttp`、OpenCode `remote`）；不再支持 `--key`。
- `wemind control-mcp install --agent <name> [--dry-run] [--json]`：写入固定 HTTP 配置；`--dry-run` 不启动 hub。
- `wemind control-mcp status --agent <name> [--json]`：比较当前条目与固定入口；hub 停止时用持久化的端口/token 还原同一条目，不误报过期。
- `wemind control-mcp remove --agent <name> [--json]`：移除条目，不触碰其它 MCP。
- 旧配置里残留 `--key`/`--source` 时，`proxy` 不再解析它们，返回明确错误：旧配置已失效，请重新运行 `wemind control-mcp install --agent <名字>` 或按文档更新为固定命令。

## 兼容性与升级

- `WECHAT_DATA_DIR` 仍支持前台直跑：brain/worker 的托管 stdio 条目把它传给 proxy，且代理和 hub 路由器只对内部 brain/worker 角色保留 `dataDir` 直连该目录的 runtime；外部 stdio 与 HTTP hub 忽略它，统一按账号注册表（HTTP 共享配置要求账号登记在 `<WEMIND_ROOT>/accounts.json` 且数据目录是 `<root>/<key>`）。前台直跑的未登记目录可用 CLI 与 ACP/managed 内部 stdio；config-direct HTTP 需用已登记账号或改 managed。
- 旧 `--key`/`--source` 配置不兼容：升级后旧 stdio 条目会启动失败并提示重新安装；不自动改写用户配置。
- 旧 HTTP 配置里的 token 继续有效：hub 首次启动时会把旧 `control-hub.json` 里的 token 迁移到 `control-hub.token`（如果独立 token 文件还不存在），避免所有旧 HTTP 配置升级后 401。
- WeMind 托管的 brain/worker 条目在启动或写副本时自动换成固定命令 + 环境变量，不需要用户手动改。

## 安全

- HTTP hub 仍只监听本机回环地址，Bearer token 校验；token 文件权限 0600。
- 外部 HTTP 请求的 `x-wemind-*` 身份头不被信任；账号选择只来自工具参数并路由到对应账号的已登记 runtime。
- 固定账号的内部 brain/worker 不能通过参数切换账号；ACP/managed 固定身份下 worker 工具列表过滤掉派发/恢复/结束/移交工具；共享 HTTP 配置下只有 `brain` 能调用派发/恢复/结束，handoff 还允许外部本地 Agent（`role` 省略或 `external`），worker 调用时拒绝。外部客户端仍可自报 `role=brain`，所以这是权限约定而非安全边界。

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

### 临时环境集成实测（2026-12-30）

用构建后的 `@wemind/cli@3.0.0`（`packages/wechat-daemon/dist/cli.js`）在临时 `WEMIND_HOME`、随机端口、假 iLink 服务端下启动 3 个真实 daemon（2 个登记账号 + 1 个未登记的 `custom-data`），62 项断言全部通过：

- **账号路由**：外部 HTTP 调 `wemind_account_list` / `wemind_whoami`；key、label、默认账号、`set-default` 切换、未知账号、未登记目录拒绝、目标 daemon 停止报错与重启恢复、hub 停止/重启 token 复用均符合预期。
- **角色权限**：`external`、`worker` 调用 `wemind_task_dispatch/restore/stop` 均被拒；外部 client 调用 `wemind_task_handoff` 正常（`worker` 调用 handoff 被拒）；`role=brain/worker` 缺 `account` 报错；`role=brain` 通过角色门禁进入业务校验（非法 cwd / 不存在任务号）；`whoami` 将 `source=brain/worker` 传到账号 daemon。
- **账号 daemon 直连 external**：看不到 3 个 brain-only 工具（dispatch/restore/stop），可以看到并调用 `wemind_task_handoff`；`wemind_help` 是外部版而非 brain 版说明。
- **stdio 身份与 dataDir**：外部 stdio 忽略残留 `WECHAT_DATA_DIR`/`WEMIND_CONTROL_ACCOUNT`；只带 `WEMIND_TASK_ROLE=worker` 仍按 external；固定 brain/worker 工具面隐藏 account/account_list，worker 隐藏 4 个不可用工具（dispatch/restore/stop/handoff），`from_task_id=7` 正确；内部 brain 可按 dataDir 直连未登记 custom-data；缺 `WEMIND_CONTROL_ACCOUNT` 启动报错。
- **配置与迁移**：`print-config --http --agent cline/opencode/pi` 分别输出 `streamableHttp` / `remote` / `http`；旧 `--key`/`--source` 参数报升级提示；临时 profile 下 `status` 识别旧条目过期、`install` 写入固定 HTTP、重复 `install` 为已是最新、hub 停止后 `status` 仍匹配、`remove` 正常；只有旧 `control-hub.json` 时 token 正确迁移到 `control-hub.token` 且旧 token 可访问新 hub；Cline/OpenCode 的 `install` 写入正确配置路径与容器类型（Cline `mcpServers` + `streamableHttp`、OpenCode `mcp.servers` + `remote`）。

用 `ilink-sandbox` 演练台（临时 `USERPROFILE`/`PI_CODING_AGENT_DIR` + 临时 hub + 内联剧本，不碰真实账号与真实 Agent 配置）跑真实 pi：

- **配置型 direct brain**：用户消息不提示 role/account，brain 依据首轮系统提示调 `wemind_whoami`，返回 `source: brain`、`can_dispatch: true`、owner 为临时账号，说明提示生效。
- **配置型 direct worker**：brain 通过 `wemind_task_dispatch` 派发任务 #1；worker 调 `wemind_whoami` 返回 `source: worker`、`can_dispatch: false`、`from_task_id: null`（配置型 worker 无进程级任务号，与说明一致），任务结果写入 `tasks.json` 并在新入站消息补发后出现在出站消息里。
- 已有预置剧本（basic/multi-turn/media/faults 等）不覆盖控制 MCP 角色与账号，本次用 `--script` 内联 JSON + 临时环境完成，未新增预置剧本（沙箱默认不登记模拟账号且 Agent 配置可能指向真实 hub，直接加预置剧本会误连真实环境）。

### 真实微信与补充实测（2026-12-30）

- **真实微信 brain**：给 wp 账号发消息调用 `wemind_whoami`，回复 `source: brain`、`can_dispatch: true`，owner 为真实用户；验证固定 HTTP 配置 + 首轮 direct 提示在真实微信链路生效。
- **真实微信 worker**：发「任务：…」派发 #87，worker 调 `wemind_whoami` 返回 `source: worker`、`can_dispatch: false`、`from_task_id: null`，任务结果正常推送回微信；测试任务已结束清理。
- **模型参数降级**：临时固定身份假 MCP 拒绝带 `role`/`account` 的 `wemind_whoami`（明确提示不接受参数）后，模型按提示仅去掉这两个参数重试并成功；全新会话里 `wemind_daemon_status` 返回业务错误时只带 `role`/`account` 调一次并原样报告，没有去掉参数重试。
- **worker 子进程环境**：真实 worker 执行 shell 打印环境，`WEMIND_CONTROL_ROLE=null`、`WEMIND_CONTROL_ACCOUNT=null`、`WEMIND_TASK_ROLE=worker`、`WEMIND_TASK_ID=null`；内部身份不随进程环境传给子进程。
- **Cline / OpenCode 真实客户端**：隔离 profile + 临时 hub 下，OpenCode ACP 日志出现 `mcp connected server=wemind_control tools=22`；Cline ACP 用配置中的 `streamableHttp` 条目成功调用 `wemind_help` 并返回 hub 说明文本。

## 关键文件

- `packages/wechat-daemon/src/control-mcp/hub/hub-tools.ts`、`router.ts`、`state.ts`、`service.ts`
- `packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`
- `packages/wechat-daemon/src/control-mcp/shared/tool-catalog.ts`、`protocol.ts`、`instructions.ts`
- `packages/wechat-daemon/src/cli/subcommands/cli-control-mcp.ts`
- `packages/wechat-daemon/src/control-mcp/config-install.ts`
- `packages/wechat-daemon/src/agents/managed/mcp-brain.ts`、`mcp-worker.ts`
- `packages/wechat-daemon/src/tasks/worker-acp.ts`
