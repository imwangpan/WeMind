# 控制 MCP（本地控制面）设计与实现

> **状态**：已实施（2026-12-01；实验功能，未随版本发布） ｜ **最后核对**：2026-12-03
>
> 多账号统一入口、全局 hub 与默认账号规则已有更新，见 [`控制MCP多账号与默认账号设计.md`](控制MCP多账号与默认账号设计.md)。
>
> **一句话**：在 `wemind` daemon 里托管一个只绑本机的 Streamable HTTP MCP 端点，让本机 Agent 能查询任务、派发任务、给任务回话；只支持 stdio 的客户端通过 `wemind control-mcp proxy` 接进来；配置型 Agent 用 `install` 写一次。
>
> **本文写什么**：目标与边界、总体架构、进程与传输、工具面、认证与运行时文件、CLI、目录边界、构建与测试、已知限制与后续演进。**不写**逐行实现；单文件职责见 [`docs/ai/代码地图.md`](../ai/代码地图.md)，日常使用见 [`docs/接入方案/接入-控制-MCP.md`](../接入方案/接入-控制-MCP.md)。

---

## 1. 背景与目标

WeMind 的两种已有形态是：

- `@wemind/wechat-mcp`：MCP Server **自己**长轮询微信，适合 Claude Desktop / Cursor 这类外部客户端；同一 bot token 不能和 daemon 同时收消息。
- `@wemind/cli` 的 daemon：自己长轮询微信、管任务表与 worker 池，`brain` 负责聊天，worker 负责执行任务。

这两种形态之外，还缺一个「本机 Agent 已经有一个正在运行的 WeMind daemon，怎么让它查任务、派任务」的入口。控制 MCP 就是补这个缺口：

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
┌──────────────────────────────────────────────────────────────┐
│ wemind daemon（唯一持有微信连接、任务表、worker 池）          │
│                                                              │
│  brain（ACP agent）                                           │
│    │  ACP session/new.mcpServers                              │
│    ▼                                                          │
│  wemind control-mcp proxy（stdio，可选）                       │
│    │  Streamable HTTP + Bearer                                │
│    ▼                                                          │
│  http://127.0.0.1:<port>/mcp                                  │
│    ├─ wemind_daemon_status                                    │
│    ├─ wemind_task_list / status / dispatch / inject / stop    │
│    └─ wemind_help                                             │
│                                                              │
│  runtime: <账号>/control-mcp.json（POSIX 0600）                │
└──────────────────────────────────────────────────────────────┘
        ▲
        │ 可选：HTTP 客户端直连
        │
  本机其它 Agent（Claude Desktop / Cursor / …）
```

三种客户端接法：

| 客户端能力            | 接法                                                                             |
| --------------------- | -------------------------------------------------------------------------------- |
| 支持 Streamable HTTP  | 直接读 `wemind control-mcp print-config --http`，填 URL + token                  |
| 只支持 stdio          | `wemind control-mcp proxy`（推荐）；或 `npx -y @wemind/cli control-mcp proxy`    |
| 配置型 Agent（pi 等） | managed 自动写副本；direct 用 `wemind control-mcp install --agent <name>` 写一次 |
| 就是 daemon 的 brain  | ACP 型自动注入；config 型按上一行走（`WEMIND_CONTROL_BRAIN=0` 关闭）             |

### 2.1 为什么不是第三个包

最初实现过独立包 `@wemind/control-mcp`，后来折回 `@wemind/cli`，原因：

1. proxy 只是 daemon 的适配器，不是独立业务；它必须和 daemon 的 `control-mcp.json` 协议、工具名、账号发现逻辑同步版本。
2. `@wemind/cli` 不能再加第二个 bin：npm 按包名推断可执行文件，`npx -y @wemind/cli` 会因为多个 bin 无法判断而失败。
3. 折进 CLI 后，用户装一个包就够了；代价是 CLI 产物多一个动态 chunk，只有执行 `control-mcp proxy` 时才加载。

因此包内按目录拆边界：

```text
packages/wechat-daemon/src/control-mcp/
  server/      # 跑在 daemon 进程：HTTP 端点、认证、工具、runtime 写/删
  client/      # 跑在 proxy 子进程：stdio MCP server + HTTP MCP client
  shared/      # 两边唯一共享的合同：协议版本、runtime 类型、说明书
  config-install.ts # direct 下把 wemind_control 写进 config 型 Agent 的配置
  boundaries.test.ts
```

`server` 不能 import `client`，`client` 不能 import `server`/`tasks`/`agents`/`acp`/`daemon`，`shared` 不能 import 任何一侧。`cli-control-mcp.ts` 通过动态 `import()` 加载 client proxy，避免 `wemind daemon` 启动时把 MCP client SDK 也加载进来。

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

`wemind control-mcp proxy` 做三件事：

1. 读 `control-mcp.json`（或 `WEMIND_CONTROL_URL` + `WEMIND_CONTROL_TOKEN`）找到 daemon。
2. 用 `@modelcontextprotocol/client` 的 `StreamableHTTPClientTransport` 连 `/mcp`。
3. 在本进程 stdio 上挂一个低层 MCP `Server`，把 `tools/list` / `tools/call` 原样转发给 daemon。

细节：

- 启动时先试连一次；连不上直接提示“WeMind daemon 没有在运行”并退出，不假装握手成功。
- `tools/list` 失败时重读 runtime 并重连一次；`tools/call` 失败只重置连接，不自动重试，避免重复派发/重复注入。
- daemon 重启后 token 会变：下一次 `tools/list` 会重读 `control-mcp.json`，不需要重启客户端。
- stdout 只走 MCP 帧；日志全部走 stderr（`createLogger("control-mcp")`）。

### 3.3 为什么默认用 proxy 而不是 HTTP 直连

- 很多 MCP 客户端只支持 stdio；proxy 是兼容性最好的入口。
- token 每次 daemon 启动都会轮换；proxy 自动重读，HTTP 直连需要用户手改配置。
- brain 通过 ACP `mcpServers` 注入 stdio 条目最稳；HTTP 条目是否被 Agent 接受取决于 Agent 实现。

HTTP 直连仍然保留，适合明确支持 Streamable HTTP、且能接受 token 轮换后手动更新的客户端。

---

## 4. 工具面

所有工具都在 `packages/wechat-daemon/src/control-mcp/server/tools.ts` 注册，共 14 个角色可见工具（brain/external 13 个，worker 隐藏 `wemind_task_dispatch` / `wemind_task_stop`）、另有 4 个只读的 `wemind_agent_guide/spec/list/check`（后者见[Agent-自助接入-guide与verify设计](Agent-自助接入-guide与verify设计.md)）：

| 工具                   | 参数                                                 | 行为                                                                                 |
| ---------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `wemind_help`          | 无                                                   | 返回控制 MCP 的使用说明（与 MCP `instructions` 同源）                                |
| `wemind_daemon_status` | 无                                                   | 返回版本、pid、owner、数据目录、任务数量                                             |
| `wemind_task_list`     | 无                                                   | 返回当前账号的任务列表（文本 + JSON）                                                |
| `wemind_task_status`   | `task_id`                                            | 返回单条任务的状态、轮次、cwd、最近结果                                              |
| `wemind_task_dispatch` | `instruction`、`agent?`、`cwd?`                      | 新建一条 worker 任务；立即返回 `#N` 回执                                             |
| `wemind_task_inject`   | `task_id`、`text`、`expects_reply?`、`from_task_id?` | 给已有任务补充要求 / 回执（worker 必须带任务身份）                                   |
| `wemind_task_stop`     | `task_id?`（数字或 `all`）                           | 结束任务；不传表示唯一那条                                                           |
| `wemind_whoami`        | 无                                                   | 返回当前控制 MCP 会话的任务身份、角色、owner                                         |
| `wemind_attach_file`   | `source`、`kind?`、`from_task_id?`                   | 把本地/相对路径/`file://`/http(s) 文件、图片或视频暂存到当前回合，随最终回复统一发出 |

约束：

- `instruction` 上限 4000 字，`text` 上限 16000 字。
- `cwd` 必须是存在的绝对目录；拒绝 UNC / 网络路径；realpath 后再校验。
- `wemind_attach_file` 只暂存，不立即发送；成功回执明确写“已接收，将随本回合最终回复发出”，回合停止/异常/取消时丢弃暂存。单回合上限 20 个，同回合按来源与类型去重。外部会话（external）没有可绑定的微信回合，返回 `EXTERNAL_SESSION_UNSUPPORTED`；brain 按 owner 绑定，worker 按会话任务号或 `from_task_id` 绑定，必须属于当前 owner 且有活跃回合。
- 最终回复文本里的 Markdown 图片 / 附件链接不再解析为媒体，只作为普通文本发出；出站媒体唯一入口是 `wemind_attach_file`。
- 返回值是 `content: [{ type: "text", text }]`；以 `❌` 开头视为失败，工具结果带 `isError: true`。
- 工具 description 用英文（给模型看），返回文案用中文（给用户看）。
- `wemind_task_dispatch` 直接派发，不经过确认；v1 的控制面是“用户显式让 Agent 派”的入口。brain 主动派活默认也走直接派发 + 10 秒拒绝窗，见 [`brain 主动派活设计`](brain-控制MCP-主动派活设计与实现.md)。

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
- `WEMIND_CONTROL_RUNTIME` 可覆盖路径；主要给测试和多账号排查用。

### 5.4 账号发现

不设 `WECHAT_DATA_DIR` / `WECHAT_ACCOUNT` 时，proxy 在 `WEMIND_HOME`（默认 `~/.wemind`）下按以下顺序找 runtime：

1. `WECHAT_DATA_DIR`
2. `WECHAT_ACCOUNT`
3. 扫描 `WEMIND_ROOT` 下所有 `control-mcp.json`，用文件里的 pid 筛掉已退出的进程；只有一个活着就用它，多个活着报错要求 `--key`
4. 最后回落 `accounts.json` 的 default key / `DATA_DIR`，只用于给出可读错误

多个账号同时跑且都有 runtime 时，不猜，报错并提示用 `--key` / 环境变量指定；多个 runtime 文件但进程都不在时也给出明确错误，不会拿默认账号覆盖真正运行的账号。

---

## 6. CLI

```bash
wemind control-mcp print-config [--http|--stdio] [--key <key|label>]
wemind control-mcp proxy [--key <key|label>]
wemind control-mcp instructions
wemind control-mcp install --agent <name> [--key <key|label>] [--dry-run] [--json]
wemind control-mcp remove --agent <name> [--json]
wemind control-mcp status --agent <name> [--json]
```

### `print-config`

- 默认 `--http`：打印 `mcpServers.wemind_control` 的 URL + Authorization。
- `--stdio`：打印 `command: process.execPath`、`args: [<cli.js>, "control-mcp", "proxy", ...]`；指定账号时把 `--key <key>` 一并写进 args，`WEMIND_HOME` / `WECHAT_DATA_DIR` / `WEMIND_CONTROL_RUNTIME` 写进 `env`；开发态入口不是 `.js` 时回退到 `wemind control-mcp proxy`。
- `--key` 指定账号；`--label` 会被 `runManage` 的全局参数解析吃掉，所以统一用 `--key`。
- HTTP 模式会探活 `/health` 并核对 pid；daemon 没跑或 runtime 文件过期时直接报错，不打印过期 token。

### `proxy`

- 长驻 stdio 转发进程；由 MCP 客户端拉起，不需要用户手动开终端。
- `--key` 可指定账号；不指定时按 §5.4 发现。
- 不启动 daemon，也不在启动时连接 daemon：首次 `tools/list` / `tools/call` 才连接；daemon 没跑时由该次调用返回可操作错误。

### `instructions`

- 打印同一份 `CONTROL_MCP_GUIDE`；适合用户手动粘给 Agent，或排查“Agent 到底看到了什么”。

### 配置型 Agent（`mcpDelivery: "config"`）

`pi`、Copilot 这类 Agent 不读 ACP `session/new.mcpServers`，只在启动时读自己的 MCP 配置文件。

- **managed**：`ensureBrainHome()` 会调 `applyBrainCopy()`，在写副本配置时追加 `wemind_control`；关闭 `WEMIND_CONTROL_BRAIN=0` / `WEMIND_CONTROL_MCP=0` 时删除旧条目，避免留下指向已关端点的死条目。
- **direct**：WeMind 仍不自动写真实配置。用户执行一次：

  ```bash
  wemind control-mcp install --agent pi
  ```

  写入前按时间戳备份；由 `McpAdapter` 严格读取 + 原子写，保留其它 MCP 和配置键；文件语法坏了直接报错，不覆盖。

- `remove` / `status` 用于卸载和检查；`--dry-run` 只报告，不写文件。
- 条目形状是 `{ command: <node>, args: [<dist/cli.js>, "control-mcp", "proxy", "--key", <key>] }`；不写 token，proxy 读 runtime 自动重连。
- 多个账号共用同一个 Agent 真实 home 时，`--key` 决定这个条目连哪个 daemon；默认账号可省略。
- 配置型 Agent 只在启动/新会话时读配置；写完要重启该 Agent（或发「新会话」）。

**为什么不做 `mcpSessionArgs`**：给每个 Agent 维护一套“本次会话额外加载 MCP”的参数（Copilot `--additional-mcp-config`、Claude `--mcp-config`、Codex `-c`）能少写一次文件，但会引入第二条注入路径、参数转义/Windows 引号/版本差异和逐 Agent 测试；v1 的通用方案是“同一个 proxy + 一个 install 命令”，会话参数等出现稳定事实标准后再考虑。

---

## 7. 目录边界与构建

```text
server/
  server.ts      # HTTP 端点、认证、runtime 生命周期
  tools.ts       # 11 个工具
  runtime.ts     # runtime 文件读写、端口/auth/env
client/
  proxy.ts       # stdio MCP server + HTTP MCP client
  proxy-backend.ts # 账号发现、runtime 读取、URL 校验
shared/
  protocol.ts    # ControlRuntime 类型、CONTROL_RUNTIME_FILE、CONTROL_PROTOCOL
  instructions.ts # CONTROL_MCP_GUIDE
  runtime.ts     # runtime 文件路径与只读解析（server/client/CLI 共用）
```

- `boundaries.test.ts` 静态检查 import 方向；新增文件不能破坏。
- `cli-control-mcp.ts` 只静态 import `shared/*`；proxy 与 proxy-backend 用动态 import。
- 构建：`tsdown` 只构建 `src/cli.ts`；proxy 被切成独立 chunk；daemon 的 control MCP 启动也改成动态 import，普通 `wemind` 命令不加载 MCP server SDK。
- 包形态：仍然是三个包（core / wechat-mcp / cli）、两个正式发布包（wechat-mcp / cli）；控制 MCP 不单独发布。

---

## 8. 测试与验收

单元/集成测试：

- `server.test.ts`：runtime `0600`（Windows 跳过断言）、`/health`、无 token/错 token 401、非本机 Origin 403、`tools/list` 11 个工具、stop 后媒体清理回调、close 删除 runtime、`WEMIND_CONTROL_MCP=0` 返回 null、`WEMIND_CONTROL_AUTH=0` 可无 token 连接。
- `cli-control-mcp.test.ts`：HTTP 带 token、auth=false 不带 headers、stdio 用 node + cli.js 且带 `--key`/`env`、`instructions`。
- `proxy-backend.test.ts`：env 优先、只给一个 env 报错、读文件、缺文件提示、拒绝远程 URL、账号发现、/health 探活。
- `proxy.test.ts`：启动不连 daemon、把 instructions 交给 MCP 客户端。
- `boundaries.test.ts`：目录 import 边界 + CLI 动态 import。
- 手工 smoke：真实 daemon + 真实 stdio proxy，`tools/list` 与 `wemind_daemon_status` 正常。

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
6. **没有 config/session 写工具**：当前只暴露任务工具；改配置、切会话仍走 `wemind` CLI 或微信指令。
7. **auth 关闭后只靠 Host/Origin**：本机同用户进程可以直连；这是刻意的本地简化。

---

## 10. 后续演进

优先级从高到低：

1. ~~brain 自动注入 + 直接派发 + 10 秒拒绝窗~~（2026-11-30 已完成，见 [`brain 主动派活设计`](brain-控制MCP-主动派活设计与实现.md)）。
2. ~~`mcpDelivery: "config"` 支持~~（2026-12-01 已完成：managed 自动写副本，direct 用 `install/remove/status`）。
3. **Agent 使用说明增强**：`instructions --for brain|external`，把“brain 用 propose、外部 Agent 用 dispatch”分开。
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
- [AGENTS.md](../../AGENTS.md) §4.23：控制 MCP 的硬约束。
