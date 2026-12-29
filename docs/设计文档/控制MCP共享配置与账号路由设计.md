# 控制 MCP 共享配置与账号路由设计

> 最后核对：2026-12-29

## 背景与目标

控制 MCP 原来有两套入口：每个账号 daemon 的 HTTP 控制服务（`control-mcp.json` 里的地址和 token），以及用 `--key`/`--source` 把某个 stdio proxy 钉死到某个账号或角色的旧配置。它们带来三个问题：

1. 每个账号、每个角色生成的 MCP 配置都不同，Agent 配置要跟着账号增删和 daemon 重启变化。
2. 外部 Agent 想访问多个账号时，只能为每个账号复制一份配置，或者依赖环境变量/命令行参数指定账号。
3. 配置型 Agent 的 `wemind_control` 条目写死了 `--key`/`--source`，升级或切换账号后容易过期，还容易被旧配置误当成别的角色。

目标：

- **固定一份配置**：所有 Agent 共用同一个 HTTP 地址或同一条 stdio 命令；WeMind 重启、停止再启动、升级后配置不变。
- **区分账号和角色**：WeMind 自己启动的 brain/worker 进程由环境变量固定账号和角色，不允许切换；外部 Agent 用同一份配置，通过工具的可选 `account` 参数选择账号，不传时走默认账号。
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
- brain/worker 的条目由 WeMind 在启动或写托管副本时生成，args 始终是 `[cliEntry, "control-mcp", "proxy"]`，账号/角色只通过环境变量传入，不写进 args。
- 配置型 Agent 的 `wemind_control` 配置由 `wemind control-mcp install --agent <name>` 写入固定 HTTP 配置（也支持 `print-config --stdio` 手动配置固定 stdio 命令）。

### 账号与角色解析

| 调用来源          | 角色       | 账号来源                                         | 工具面                                                                  |
| ----------------- | ---------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| WeMind brain      | `brain`    | `WEMIND_CONTROL_ACCOUNT`（进程注入）             | 该账号工具，隐藏 `account` 参数                                         |
| WeMind worker     | `worker`   | `WEMIND_CONTROL_ACCOUNT`（进程注入）             | 该账号工具，隐藏 `account` 参数，并过滤掉 dispatch/restore/handoff/stop |
| 外部 HTTP 客户端  | `external` | 工具参数 `account`（key 或 label），否则默认账号 | 全部账号相关工具 + `wemind_account_list`                                |
| 外部 stdio 客户端 | `external` | 同外部 HTTP                                      | 同外部 HTTP                                                             |

- `account` 参数只出现在未固定账号的 hub 工具面；`wemind_account_list` 也只在未固定账号时提供。
- 默认账号沿用现有账号体系：注册的第一个账号自动成为默认账号；`wemind set-default <key>` 可修改；登录第二个账号时提示当前默认账号并询问是否切换。
- hub 把每次调用路由到目标账号 daemon 的 `/mcp`，只转发一次，不跨账号重试；目标账号 daemon 没运行时返回明确错误。
- 请求上下文头只保留 `x-wemind-cwd`（项目作用域），忽略外部传入的 `x-wemind-source`/`x-wemind-task-id`，防止伪造角色或任务身份。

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

- 旧 `--key`/`--source` 配置不兼容：升级后旧 stdio 条目会启动失败并提示重新安装；不自动改写用户配置。
- 旧 HTTP 配置里的 token 继续有效：hub 首次启动时会把旧 `control-hub.json` 里的 token 迁移到 `control-hub.token`（如果独立 token 文件还不存在），避免所有旧 HTTP 配置升级后 401。
- WeMind 托管的 brain/worker 条目在启动或写副本时自动换成固定命令 + 环境变量，不需要用户手动改。

## 安全

- HTTP hub 仍只监听本机回环地址，Bearer token 校验；token 文件权限 0600。
- 外部 HTTP 请求的 `x-wemind-*` 身份头不被信任；账号选择只来自工具参数并路由到对应账号的已登记 runtime。
- 固定账号的内部 brain/worker 不能通过参数切换账号；worker 工具面过滤掉派发/结束类工具。

## 实测验证

2026-12-29 在临时 `WEMIND_HOME`、端口 `18777` 下用构建后的 `packages/wechat-daemon/dist/cli.js` 实测：

- `wemind control-mcp print-config --stdio`：输出固定 `node <cli.js> control-mcp proxy`，无 `--key` / `--source`。
- `wemind control-mcp print-config --key abc`、`wemind control-mcp proxy --source brain`：均退出码 1，并提示「旧版 --key/--source 配置已不再支持：请重新运行 wemind control-mcp install --agent <名字> 更新配置，或按文档使用固定命令 wemind control-mcp proxy。」
- `wemind control-mcp hub start --json` → 已启动；`print-config --http` 输出固定 `http://127.0.0.1:18777/mcp` + Bearer token；`hub status --json` 返回 `running: true`；`hub stop --json` 正常停止；token 持久化在 `control-hub.token`。
- 自动化测试：`npx vitest run` 覆盖 `hub.test.ts`、`cli-control-mcp.test.ts`、`config-install.test.ts`、`mcp-brain-control.test.ts`、`pi.test.ts`、`boundaries.test.ts`，6 个文件 55 项全部通过；包含固定身份（brain/worker 隐藏 `account` 参数与账号列表、worker 隐藏派发/恢复/移交/结束工具）和旧参数报错。
- `npm run docs:tables` 通过；`npm run verify` 全部通过（197 个测试文件，2177 项通过 / 8 项跳过，含类型检查、lint、格式、文档守卫）。

## 关键文件

- `packages/wechat-daemon/src/control-mcp/hub/hub-tools.ts`、`router.ts`、`state.ts`、`service.ts`
- `packages/wechat-daemon/src/control-mcp/client/hub-proxy.ts`
- `packages/wechat-daemon/src/control-mcp/shared/tool-catalog.ts`、`protocol.ts`、`instructions.ts`
- `packages/wechat-daemon/src/cli/subcommands/cli-control-mcp.ts`
- `packages/wechat-daemon/src/control-mcp/config-install.ts`
- `packages/wechat-daemon/src/agents/managed/mcp-brain.ts`、`mcp-worker.ts`
- `packages/wechat-daemon/src/tasks/worker-acp.ts`
