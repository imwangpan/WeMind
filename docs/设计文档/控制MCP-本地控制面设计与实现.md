# 控制 MCP（本地控制面）设计与实现

> **状态**：已实施（2026-12-01） ｜ **最后核对**：2026-12-30
>
> 多账号 hub 与默认账号见 [`控制MCP多账号与默认账号设计.md`](控制MCP多账号与默认账号设计.md)；固定共享配置、角色权限与账号路由的现行行为见 [`控制MCP共享配置与账号路由设计.md`](控制MCP共享配置与账号路由设计.md)。
>
> **一句话**：每个账号的 daemon 托管一个只绑本机的 Streamable HTTP MCP 端点，全局 hub 与固定 stdio 代理把本机客户端按账号/角色路由到它；配置型 Agent 用 `install` 写固定 HTTP 配置。
>
> **本文写什么**：目标与边界、总体架构、进程与传输、工具面、认证与运行时文件、CLI、目录边界、构建与测试、已知限制与后续演进。**不写**逐行实现；单文件职责见 [`docs/ai/代码地图.md`](../ai/代码地图.md)，日常使用见 [`docs/接入方案/接入-控制-MCP.md`](../接入方案/接入-控制-MCP.md)。

---

## 1. 背景与目标

WeMind 的两种已有形态是：

- `@wemind/wechat-mcp`：MCP Server **自己**长轮询微信，适合 Claude Desktop / Cursor 这类外部客户端；同一 bot token 不能和 daemon 同时收消息。
- `@wemind/cli` 的 daemon：自己长轮询微信、管任务表与 worker 池，`brain` 负责聊天，worker 负责执行任务。

这两种形态之外，还缺一个「本机 Agent 已经有一个正在运行的 WeMind daemon，怎么让它查任务、看详情、补话；brain 还能派发和结束任务」的入口。控制 MCP 就是补这个缺口：

| 目标     | 说明                                                                         |
| -------- | ---------------------------------------------------------------------------- |
| 查询     | 看当前账号在跑哪些任务、状态、最近结果                                       |
| 派发     | 从本机 Agent 创建一条 worker 任务，不占用微信对话                            |
| 回话     | 给已有任务补充要求                                                           |
| 结束     | 结束某条任务或全部任务                                                       |
| 自助说明 | MCP `instructions` + `wemind_help` + `print-config`，让 Agent 自己知道怎么用 |

**不做什么**：

- 不替代 `@wemind/wechat-mcp`：控制 MCP 不登录微信、不拉消息、不发微信消息。
- 不做第二个 poller：同一 bot token 永远只允许一个程序收消息。
- 不在 v1 暴露 `send_text_message` / `get_messages`；微信收发仍只走 daemon 自己的管线。
- 不做远程公网访问；当前只绑 `127.0.0.1`，远程访问留到以后。

---

## 2. 总体架构

```text
Claude Desktop / Cursor / 配置型 Agent / 外部脚本
        │  HTTP（固定 hub 127.0.0.1:8777/mcp）
        │  或固定 stdio（wemind control-mcp proxy）
        ▼
全局控制 MCP hub / 共享路由（账号解析、默认账号、角色权限）
        │  按账号读 <账号>/control-mcp.json
        ▼
每个账号 daemon 内的 Streamable HTTP MCP 端点（127.0.0.1:<随机端口>/mcp）
        ├─ wemind_daemon_status / wemind_whoami / 任务工具
        ├─ wemind_attach_file / 记忆工具
        └─ 任务表、worker 进程池、微信发送通道
```

客户端接法：

| 客户端能力                    | 接法                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 支持 Streamable HTTP          | 固定 hub 地址 + 持久 token（`print-config --http`）                                                                                                       |
| 只支持 stdio                  | 固定命令 `wemind control-mcp proxy`（`print-config --stdio`）；外部按工具参数 `account` 选账号，内部 brain/worker 由环境身份或首轮提示传 `role`/`account` |
| 配置型 Agent（pi/Copilot 等） | managed 自动写副本；direct 用 `wemind control-mcp install --agent <name>` 写固定 HTTP 配置                                                                |
| daemon 自己的 brain / worker  | ACP 型自动注入固定 stdio 条目；managed 配置型写副本；direct 配置型按共享 HTTP 配置 + 首轮提示                                                             |

### 2.1 为什么不是第三个包

最初实现过独立包 `@wemind/control-mcp`，后来折回 `@wemind/cli`，原因：

1. proxy 只是 daemon 的适配器，不是独立业务；它必须和 daemon 的 `control-mcp.json` 协议、工具名、账号发现逻辑同步版本。
2. `@wemind/cli` 不能再加第二个 bin：npm 按包名推断可执行文件，`npx -y @wemind/cli` 会因为多个 bin 无法判断而失败。
3. 折进 CLI 后，用户装一个包就够了；代价是 CLI 产物多一个动态 chunk，只有执行 `control-mcp proxy` 时才加载。

因此包内按目录拆边界：

```text
packages/wechat-daemon/src/control-mcp/
  server/      # 账号 daemon 的 HTTP 端点、认证、工具、runtime、任务 API
  hub/         # 全局 hub 服务、账号解析/路由、共享工具面、状态与启停
  client/      # stdio 代理（hub-proxy.ts）与 CLI 任务 API 客户端（task-api.ts）
  shared/      # 协议、runtime 读取、工具目录、说明书、账号无关工具
  config-install.ts # direct 下把 wemind_control 写进 config 型 Agent 的配置
  boundaries.test.ts
```

`server` 不能 import `client`；`client` 不能 import `server`/`tasks`/`agents`/`acp`/`daemon`；`shared` 不依赖 server/client 实现；`hub` 复用 `server` 的 HTTP 校验和 `shared` 的定义。`cli-control-mcp.ts` 通过动态 `import()` 加载 `client/hub-proxy.js`，避免 `wemind daemon` 启动时把 MCP client SDK 也加载进来。

---

## 3. 进程与传输

### 3.1 daemon 侧：HTTP MCP

- 传输：Streamable HTTP MCP，路径 `/mcp`；健康检查 `/health`。
- 绑定：只绑 `127.0.0.1`；端口默认随机（`0`），可用 `WEMIND_CONTROL_PORT` 固定。
- SDK：`@modelcontextprotocol/server` 的 `createMcpHandler()` + `@modelcontextprotocol/node` 的 `toNodeHandler()`。
- 每个请求由 `createMcpHandler` 的 factory 新建一个 `McpServer`，请求结束回收；不在请求之间共享会话状态。
- 请求体上限 4 MiB；超限由 SDK 返回 413。
- `WEMIND_CONTROL_MCP=0` 时不启动；启动失败只记 WARN，不影响微信主流程。

#### 为什么默认随机端口

- 控制 MCP 是**每个账号的 daemon 各自托管**的本地服务，不是全局单例。多账号同时运行时，每个 daemon 都需要自己的端点。
- 固定端口会让多个 daemon 抢同一个端口：第一个绑上，后面的绑定失败，只能记 WARN；端口还可能和本机其它服务冲突。随机端口由操作系统在 `listen(0)` 时分配当前空闲端口，天然做到每个 daemon 唯一，不需要端口段、回退或自动递增。
- 端点地址不靠固定端口约定，靠 `<账号>/control-mcp.json` 发现。客户端读 runtime 文件拿 URL，具体端口是多少无所谓；`wemind control-mcp proxy` 每次启动都重读，daemon 重启换了端口也能接上。
- 需要稳定 URL 的场景（手工 curl、固定配置）再用 `WEMIND_CONTROL_PORT` 显式固定；这时要自己保证同一时间只有一个 daemon 用这个端口。固定端口不是默认值，也不做自动 +1：自动递增会让实际端口不可预测，配置和排障反而更复杂。
- 随机端口不改变安全边界：仍然只绑 `127.0.0.1`，仍然校验 Host/Origin 并要求 Bearer token。端口随机不是安全措施，只是避免冲突和配置负担。

### 3.2 客户端侧：stdio proxy

`wemind control-mcp proxy` 不接收 `--key` / `--source`，所有客户端共用一条命令；它在本进程挂 stdio MCP server，由 `control-mcp/hub/hub-tools.ts` + `hub/router.ts` 处理工具面与转发（与 HTTP hub 共用同一套代码）。

- 身份来自受信任进程环境：只有 `WEMIND_CONTROL_ROLE=brain|worker` 时才读 `WEMIND_CONTROL_ACCOUNT`（缺少账号直接报错），只有 `worker` 才读 `WEMIND_TASK_ID`；外部客户端不设这些变量。`WEMIND_CONTROL_ROLE` 只由 WeMind 生成的 ACP/managed stdio 条目注入。
- 固定真实账号的内部身份下，`tools/list` 按角色过滤，不暴露 `account` 参数和 `wemind_account_list`；未固定身份的共享工具面保留全量工具列表，`account`/`role` 在每次 `tools/call` 时判定（只有 `brain` 能派发/恢复/结束，handoff 允许 `brain` 与外部本地 Agent，worker 不能用；`role=brain/worker` 必须带 `account`）。
- 启动时不连 daemon，也不要求 hub 进程在运行；每次调用重新读目标账号的 `control-mcp.json`，用 Streamable HTTP + Bearer 只转发一次，不跨账号重试；daemon 重启后下一次调用自动用新地址/新 token。
- `WECHAT_DATA_DIR` 只对内部 brain/worker 生效，用于前台直跑的自定义数据目录；外部 stdio 忽略它，按账号注册表/默认账号路由。
- stdout 只走 MCP 帧；日志全部走 stderr（`createLogger("control-mcp")`）。

### 3.3 为什么同时保留 HTTP hub 与 stdio proxy

- 只支持 stdio 的客户端用固定命令 `wemind control-mcp proxy`；支持 Streamable HTTP 的客户端用固定 hub 地址。两边的账号解析、工具面、错误文案都来自同一套代码。
- 两者都是固定配置：hub 用持久 token（`control-hub.token`），stdio proxy 不写 token，由 router 每次读账号 runtime；daemon 重启、账号增删、升级都不需要重新生成客户端配置。
- brain/worker 在 ACP/managed 下通过 ACP `mcpServers` 注入固定 stdio 条目最稳；配置型 Agent 的 direct 入口用 `install` 写固定 hub HTTP 配置。

---

## 4. 工具面

工具定义集中在 `control-mcp/shared/tool-catalog.ts`，daemon 控制 MCP 与 hub 共用同一份名称、描述和 schema；账号无关工具（`wemind_help`、`wemind_agent_guide/spec/list/check`）在 `shared/account-free-tools.ts`，共享工具面另有 `wemind_account_list`。完整工具表与参数见[功能手册 10](../功能手册/10-控制-MCP.md) 和[接入-控制MCP](../接入方案/接入-控制-MCP.md)。

角色权限和约束：

- 只有 `brain` 能调用 `wemind_task_dispatch`、`wemind_task_restore`、`wemind_task_stop`；`wemind_task_handoff` 允许 `brain` 和外部本地 Agent（`role` 省略或 `external`），`worker` 不能调用这 4 个工具。ACP/managed 固定 stdio 身份下 worker 的列表直接不注册这些工具；共享 HTTP hub 的 `tools/list` 拿不到角色，限制在 `tools/call` 判定。
- `role=brain` / `role=worker` 必须同时传 `account`，缺 `account` 报错；`role=external` 或省略时 `account` 可选，省略走默认账号。ACP/managed 固定身份没有 `account` 参数，也不暴露 `wemind_account_list`。
- `wemind_task_dispatch` 在 brain 回合内先进入 10 秒 `pending` / 拒绝窗，返回 `MUST_SEND_VERBATIM`；外部客户端与 worker 不能派发。
- `instruction` 上限 4000 字，`text` 上限 16000 字；`cwd` 必须是存在的绝对目录，拒绝 UNC/网络路径，realpath 后再校验。
- `wemind_attach_file` 只暂存，不立即发送；成功回执明确写“已接收，将随本回合最终回复发出”，回合停止/异常/取消时丢弃暂存。单回合上限 20 个，同回合按来源与类型去重。外部会话没有可绑定的微信回合，返回 `EXTERNAL_SESSION_UNSUPPORTED`；brain 按 owner 绑定，worker 按会话任务号或 `from_task_id` 绑定，必须属于当前 owner 且有活跃回合。
- 最终回复文本里的 Markdown 图片 / 附件链接不再解析为媒体，只作为普通文本发出；出站媒体唯一入口是 `wemind_attach_file`。
- 返回值是 `content: [{ type: "text", text }]`；以 `❌` 开头视为失败，工具结果带 `isError: true`。工具 description 用英文（给模型看），返回文案用中文（给用户看）。
- brain 主动派活默认走直接派发 + 10 秒拒绝窗，见 [`brain 主动派活设计`](brain-控制MCP-主动派活设计与实现.md)。

---

## 5. 认证与运行时文件

### 5.1 token

- daemon 启动时生成 32 字节随机 token（hex），只存在本机。
- 请求头：`Authorization: Bearer <token>`。
- 比较用 `timingSafeEqual`，长度不等直接失败。
- `WEMIND_CONTROL_AUTH=0|false|off|no` 时关闭 Bearer 校验；仍保留 Host / Origin / 请求体上限。默认开启。
- Bearer 不是强安全边界：本机同用户进程可以读 `control-mcp.json`。它主要挡“本机其它程序误调”“跨 OS 用户连 loopback”“浏览器/DNS rebinding 的顺手请求”。

### 5.2 Host / Origin

- Host 只接受 `127.0.0.1`、`localhost`、`[::1]`（可带端口）。
- Origin 只接受本地来源或 `null`；非本机来源返回 403。
- 这是 DNS rebinding 的第一层；不是完整防护。

### 5.3 `control-mcp.json`

位置：`<账号目录>/control-mcp.json`；POSIX `0600`（Windows 的 `chmod` 是 no-op，依赖用户目录 ACL）；daemon 启动时写入，正常退出时删除。

```json
{
  "protocol": 1,
  "pid": 12345,
  "url": "http://127.0.0.1:45678/mcp",
  "token": "…",
  "auth": true,
  "version": "2.2.0",
  "startedAt": 1760000000000
}
```

- `protocol` 用于 proxy 与 daemon 的兼容检查；当前为 `1`。
- `auth: false` 时 proxy 仍可发送 token，服务端忽略；`print-config` 不再输出 Authorization。
- 文件加入附件敏感名单，避免 Agent 通过 `wemind_attach_file` 把 token 发出去。
- hub 的运行态另存放在 `<WEMIND_ROOT>/control-hub.json`；持久 token 在 `<WEMIND_ROOT>/control-hub.token`（Hub 停止时不删除，重启/升级复用），上次实际端口在 `control-hub.port`。

### 5.4 账号解析与发现

- 外部客户端不传 `account` 时使用 `<WEMIND_ROOT>/accounts.json` 的默认账号；传 `account` 时先按 key 精确匹配，再按唯一 label 匹配，找不到或重名报错并列出可用账号，不跨账号回退。
- HTTP hub 只按注册表读取 `<WEMIND_ROOT>/<key>/control-mcp.json`，不接受请求里的 dataDir；共享 HTTP 配置要求账号已登记且数据目录在 `<root>/<key>`。
- 内部 brain/worker 由环境身份固定账号；前台直跑且数据目录不在默认根下时，`WECHAT_DATA_DIR` 只对内部 brain/worker 的 stdio 代理保留并按该目录找 runtime；外部 stdio 忽略它。config-direct 走 HTTP hub 时需用已登记账号，或改用 managed/ACP。

---

## 6. CLI

```bash
wemind control-mcp print-config [--http|--stdio] [--agent <name>]
wemind control-mcp proxy
wemind control-mcp instructions
wemind control-mcp install --agent <name> [--dry-run] [--json]
wemind control-mcp remove --agent <name> [--json]
wemind control-mcp status --agent <name> [--json]
wemind control-mcp hub start|stop|status|restart [--json]
```

### `print-config`

- 默认 `--http`：先确保 hub 运行，再输出固定 hub 的 `mcpServers.wemind_control`（URL + Authorization）；可带 `--agent <name>` 按该 Agent 的 `mcpHttpType` 输出 `type`（Cline/OpenCode）。
- `--stdio`：输出固定 `wemind control-mcp proxy` 命令（`node <cli.js> control-mcp proxy`，开发态入口不是 .js 时回退到 `wemind`）；不写账号、角色、token 或 env。
- 旧参数 `--key` / `--source` 直接报错并提示重新 `install` 或按固定命令更新。

### `proxy`

- 长驻 stdio 转发进程；由 MCP 客户端拉起，不需要用户手动开终端；不接受参数。
- 不启动 daemon，也不要求 hub 进程运行：启动时不连 daemon，`tools/list` 在本地生成；首次调用工具时按目标账号读取 runtime 并连接。
- 身份由进程环境（`WEMIND_CONTROL_ROLE` + `WEMIND_CONTROL_ACCOUNT`，仅 WeMind 生成的条目注入）或共享工具面的 `role` 参数决定；详见共享配置设计。

### `instructions`

- 打印 `CONTROL_HUB_GUIDE`（共享多账号工具面的说明）；固定 stdio 会话用各自角色的 guide。

### 配置型 Agent（`mcpDelivery: "config"`）

`pi`、Copilot 这类 Agent 不读 ACP `session/new.mcpServers`，只在启动时读自己的 MCP 配置文件。

- **managed**：`ensureBrainHome()` 会调 `applyBrainCopy()`，在写副本配置时追加 `wemind_control` 固定 stdio 条目（带角色/账号环境变量）；关闭 `WEMIND_CONTROL_BRAIN=0` / `WEMIND_CONTROL_MCP=0` 时删除旧条目。
- **direct**：WeMind 不自动写真实配置。用户执行一次 `wemind control-mcp install --agent <name>`：
  写入前按时间戳备份；由 `McpAdapter` 严格读取 + 原子写，保留其它 MCP 和配置键；文件语法坏了直接报错，不覆盖。
- `remove` / `status` 用于卸载和检查；`--dry-run` 只报告，不写配置文件（仍会读取/初始化持久 token）。
- 写出的条目是固定 hub HTTP 配置 `{ type: "http", url: "http://127.0.0.1:8777/mcp", headers: { Authorization: "Bearer <token>" } }`（Cline 用 `streamableHttp`，OpenCode 用 `remote`；`install` 会按 Agent 类型的 `mcpHttpType` 生成）。不再写 `--key`。
- 配置型 Agent 只在启动/新会话时读配置；写完要重启该 Agent（或发「新会话」）。

**为什么不做 `mcpSessionArgs`**：给每个 Agent 维护一套“本次会话额外加载 MCP”的参数（Copilot `--additional-mcp-config`、Claude `--mcp-config`、Codex `-c`）能少写一次文件，但会引入第二条注入路径、参数转义/Windows 引号/版本差异和逐 Agent 测试；通用方案是“固定 proxy/hub + install 命令”。
---

## 7. 目录边界与构建

```text
server/
  server.ts / tools.ts / task-api.ts / memory-tools.ts / runtime.ts
hub/
  service.ts / manager.ts / router.ts / hub-tools.ts / registry.ts / state.ts
client/
  hub-proxy.ts / task-api.ts
shared/
  protocol.ts / tool-catalog.ts / account-free-tools.ts / instructions.ts / runtime.ts / task-api.ts
config-install.ts
```

- `boundaries.test.ts` 静态检查 client/server/shared 的 import 方向；新增文件不能破坏。
- `cli-control-mcp.ts` 只静态 import `shared/*`，`control-mcp proxy` 用动态 import 加载 `client/hub-proxy.js`。
- 构建：`tsdown` 只构建 `src/cli.ts`；hub/proxy 被切成按需加载的 chunk；daemon 启动不加载 MCP server SDK。
- 包形态：三个包（core / wechat-mcp / cli）、两个正式发布包（wechat-mcp / cli）；控制 MCP 不单独发布。

---

## 8. 测试与验收

单元/集成测试：

- `server.test.ts`：runtime `0600`（Windows 跳过断言）、`/health`、无 token/错 token 401、非本机 Origin 403、工具列表与角色过滤、stop 后媒体清理回调、close 删除 runtime、`WEMIND_CONTROL_MCP=0`、`WEMIND_CONTROL_AUTH=0`。
- `hub.test.ts`：账号解析、默认账号、label 重名、dataDir 仅内部生效、HTTP hub 鉴权与 headers 防伪、token 持久化、并发启动、`wemind_account_list`、角色/权限调用判定。
- `cli-control-mcp.test.ts`：print-config HTTP/stdio、旧参数报错、stdio 代理环境身份（含 external 忽略 dataDir/账号残留）、status 文案。
- `config-install.test.ts`：写入保留其它 MCP、备份、dry-run、移除、坏 JSON 不覆盖、Cline/OpenCode 的 HTTP type。
- `client/task-api.test.ts`：CLI 任务 API 的 `WEMIND_TASK_ROLE` / `WEMIND_CONTROL_ROLE` 来源头。
- `boundaries.test.ts`：目录 import 边界 + CLI 动态 import。

验收：

```bash
npm run typecheck
npm test -w packages/wechat-daemon
npm run verify
```

---

## 9. 已知限制

1. **brain 自动注入已实现，但有边界**：`direct` 与 `managed + mcpDelivery:"acp"` 会自动注入；`mcpDelivery:"config"` 的 Agent 在 managed 下自动写副本，direct 下需执行一次 `wemind control-mcp install --agent <name>`；旧会话可能要发一次「新会话」。
2. **brain 主动派活已实现**：默认直接派发 + 10 秒「拒绝」窗；详见 [`brain 主动派活设计`](brain-控制MCP-主动派活设计与实现.md)。
3. **配置型 Agent 在 direct 下不是零操作**：需要显式 `install`；这是为了不自动改真实配置。managed 不受影响。
4. **旧会话**：升级前已经存在的 ACP 会话，`session/load` 是否接受新的 `mcpServers` 取决于 Agent；看不到工具时发一次「新会话」。
5. **没有远程访问**：只绑 loopback；跨机访问需要另加 gateway/TLS/认证，不在本设计范围。
6. **没有 config/session 写工具**：当前只暴露任务、记忆、附件和 agent 排查工具；改配置、切会话仍走 `wemind` CLI 或微信指令。
7. **auth 关闭后只靠 Host/Origin**：本机同用户进程可以直连；这是刻意的本地简化。
8. **共享 HTTP 配置下工具列表不按角色隐藏**：`tools/list` 阶段拿不到角色，列表始终是全量工具；权限在 `tools/call` 判定。外部客户端不能派发/恢复/结束，但可调用 `wemind_task_handoff` 把本地 Agent 会话交给 WeMind；worker 这 4 个工具都不能用，只有 `brain` 能派发/恢复/结束。

---

## 10. 后续演进

优先级从高到低：

1. ~~brain 自动注入 + 直接派发 + 10 秒拒绝窗~~（2026-11-30 已完成，见 [`brain 主动派活设计`](brain-控制MCP-主动派活设计与实现.md)）。
2. ~~`mcpDelivery: "config"` 支持~~（2026-12-01 已完成：managed 自动写副本，direct 用 `install/remove/status`）。
3. **Agent 使用说明增强**：`instructions --for brain|worker|external`，把 brain 与受限的 worker/外部工具集分开。
4. **`wemind control-mcp status` 扩展**：当前只查配置文件条目；以后可同时显示端点、pid、协议、auth、任务数。
5. **config/session 工具**：复用 `daemon-control.ts` 的 `handleControlRequest()`，把 `config.reload`、`session.*` 暴露给本机 Agent。
6. **远程访问**：gateway + TLS + 更强的认证；当前不承诺。

---

## 11. 关键决策记录

| 决策               | 选择                                                        | 理由                                                                          |
| ------------------ | ----------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 独立包还是折进 CLI | 折进 `@wemind/cli`                                          | proxy 与 daemon 协议强绑定；CLI 不能加第二个 bin；少一个发布包                |
| HTTP 还是 stdio    | 两者都支持                                                  | HTTP 适合常驻/多客户端；stdio proxy 兼容只支持 stdio 的客户端                 |
| 默认认证           | Bearer 默认开                                               | 成本低，挡误调和跨用户 loopback；本地同用户不是强边界                         |
| 默认绑定           | `127.0.0.1`                                                 | 不暴露到局域网；远程以后再说                                                  |
| 端口策略           | 默认随机（`listen(0)`），需要时 `WEMIND_CONTROL_PORT` 固定  | 每个账号一个 daemon，固定端口会互相抢；runtime 文件负责发现                   |
| 工具面             | 任务读写都开                                                | 用户明确要求；先不做 config/session                                           |
| brain 注入         | ACP 自动；config 型 managed 自动写副本、direct 显式 install | 会话创建时注入最省事；不自动改 direct 真实配置；`WEMIND_CONTROL_BRAIN=0` 关闭 |
| 配置型 Agent 投递  | 不引入 `mcpSessionArgs`                                     | 会话参数逐 Agent 适配、转义和测试成本高；统一 proxy + install 更通用          |
| 独立包命名         | `wemind control-mcp proxy`                                  | `control-mcp` 是命名空间，`proxy` 是动作；避免默认命令挂住                    |

---

## 12. 延伸阅读

- [接入-控制-MCP.md](../接入方案/接入-控制-MCP.md)：面向用户的配置、工具表、故障排查。
- [repowiki 02-系统架构.md](../repowiki/02-系统架构.md)：三包协作与进程模型。
- [repowiki 06-ACP-大脑与副本.md](../repowiki/06-ACP-大脑与副本.md)：ACP 会话、MCP 投递与 `direct`/`managed`。
- [docs/ai/代码地图.md](../ai/代码地图.md)：单文件职责。
- [AGENTS.md](../../AGENTS.md)：控制 MCP 与单实例收消息等硬约束。
